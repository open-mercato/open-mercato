import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api';
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures';
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures';
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import {
  createProductFixture,
  deleteCatalogProductIfExists,
} from '@open-mercato/core/helpers/integration/catalogFixtures';
import {
  createRandomCurrencyFixture,
  deleteCurrenciesEntityIfExists,
} from '@open-mercato/core/helpers/integration/currenciesFixtures';
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures';

export const integrationMeta = { dependsOnModules: ['catalog', 'ai_assistant'] };

const ACTIONS = '/api/ai_assistant/ai/actions';
const AGENT_ID = 'catalog.merchandising_assistant';
const SINGLE_TOOL = 'catalog.update_product';
const BULK_TOOL = 'catalog.bulk_update_products';

type Cleanup = () => Promise<void>;

type ConfirmResponse = {
  ok?: boolean;
  code?: string;
  error?: string;
  pendingAction?: {
    status?: string;
    executionResult?: {
      error?: { code?: string; message?: string };
    } | null;
    failedRecords?: Array<{ recordId: string; error: { code: string; message: string } }> | null;
  };
};

type ProductRow = { title: string; version: string };
type PriceRow = { unitPriceGross: string | null; unitPriceNet: string | null; version: string };

async function readProductRow(productId: string): Promise<ProductRow> {
  return withClient(async (client) => {
    const result = await client.query<{ title: string; updated_at: Date }>(
      'select title, updated_at from catalog_products where id = $1',
      [productId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`[internal] product ${productId} not found`);
    return { title: row.title, version: new Date(row.updated_at).toISOString() };
  });
}

async function readPriceRow(priceId: string): Promise<PriceRow> {
  return withClient(async (client) => {
    const result = await client.query<{
      unit_price_gross: string | null;
      unit_price_net: string | null;
      updated_at: Date;
    }>(
      'select unit_price_gross, unit_price_net, updated_at from catalog_product_variant_prices where id = $1',
      [priceId],
    );
    const row = result.rows[0];
    if (!row) throw new Error(`[internal] price ${priceId} not found`);
    return {
      unitPriceGross: row.unit_price_gross,
      unitPriceNet: row.unit_price_net,
      version: new Date(row.updated_at).toISOString(),
    };
  });
}

async function seedPendingAction(input: {
  tenantId: string;
  organizationId: string | null;
  createdByUserId: string;
  toolName: string;
  normalizedInput: Record<string, unknown>;
  targetRecordId?: string;
  recordVersion?: string;
  fieldDiff?: Array<{ field: string; before?: unknown; after?: unknown }>;
  records?: Array<{
    recordId: string;
    entityType: string;
    label: string;
    fieldDiff: Array<{ field: string; before?: unknown; after?: unknown }>;
    recordVersion: string;
  }>;
}): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into ai_pending_actions
         (id, tenant_id, organization_id, agent_id, tool_name, normalized_input,
          field_diff, records, attachment_ids, idempotency_key, created_by_user_id,
          status, queue_mode, created_at, expires_at, channel, target_entity_type,
          target_record_id, record_version)
       values
         (gen_random_uuid(), $1, $2, $3, $4, $5::jsonb,
          $6::jsonb, $7::jsonb, '[]'::jsonb, $8, $9,
          'pending', 'inline', now(), now() + interval '60 minutes', 'agent', 'catalog.product',
          $10, $11)
       returning id`,
      [
        input.tenantId,
        input.organizationId,
        AGENT_ID,
        input.toolName,
        JSON.stringify(input.normalizedInput),
        JSON.stringify(input.fieldDiff ?? []),
        input.records ? JSON.stringify(input.records) : null,
        `it-7505-${randomUUID()}`,
        input.createdByUserId,
        input.targetRecordId ?? null,
        input.recordVersion ?? null,
      ],
    );
    return result.rows[0].id;
  });
}

async function deletePendingAction(id: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from ai_pending_actions where id = $1', [id]);
  });
}

async function createPriceKindFixture(
  request: APIRequestContext,
  token: string,
  stamp: string,
  cleanups: Cleanup[],
  displayMode: 'including-tax' | 'excluding-tax' = 'including-tax',
  headers?: Record<string, string>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', '/api/catalog/price-kinds', {
    token,
    headers,
    data: {
      code: `qa_7505_${stamp}`,
      title: `QA 7505 ${stamp}`,
      displayMode,
    },
  });
  expect(response.status(), `price kind create failed: ${response.status()}`).toBe(201);
  const id = expectId(
    (await readJsonSafe<{ id?: string }>(response))?.id,
    'price kind fixture should return id',
  );
  cleanups.push(() => deleteGeneralEntityIfExists(request, token, '/api/catalog/price-kinds', id));
  return id;
}

async function createProductAndPrice(params: {
  request: APIRequestContext;
  token: string;
  label: string;
  stamp: string;
  priceKindId: string;
  currencyCode: string;
  unitPriceGross: number;
  cleanups: Cleanup[];
}): Promise<{ productId: string; priceId: string; product: ProductRow; price: PriceRow }> {
  const productId = await createProductFixture(params.request, params.token, {
    title: `IT 7505 ${params.label} ${params.stamp}`,
    sku: `IT-7505-${params.label}-${params.stamp}`,
  });
  params.cleanups.push(() => deleteCatalogProductIfExists(params.request, params.token, productId));

  const priceRes = await apiRequest(params.request, 'POST', '/api/catalog/prices', {
    token: params.token,
    data: {
      productId,
      priceKindId: params.priceKindId,
      currencyCode: params.currencyCode,
      unitPriceGross: params.unitPriceGross,
    },
  });
  expect(priceRes.status(), `price create failed: ${priceRes.status()}`).toBe(201);
  const priceId = expectId(
    (await readJsonSafe<{ id?: string }>(priceRes))?.id,
    'price fixture should return id',
  );
  params.cleanups.push(() => deleteGeneralEntityIfExists(params.request, params.token, '/api/catalog/prices', priceId));

  return {
    productId,
    priceId,
    product: await readProductRow(productId),
    price: await readPriceRow(priceId),
  };
}

function makePriceDiffEntry(params: {
  priceId: string;
  priceKindId: string;
  currencyCode: string;
  beforeAmount: string;
  afterAmount: string;
  updatedAt: string;
}) {
  return {
    field: 'price',
    before: {
      priceId: params.priceId,
      priceKindId: params.priceKindId,
      currencyCode: params.currencyCode,
      mode: 'gross',
      amount: params.beforeAmount,
      updatedAt: params.updatedAt,
    },
    after: {
      priceId: params.priceId,
      priceKindId: params.priceKindId,
      currencyCode: params.currencyCode,
      mode: 'gross',
      amount: params.afterAmount,
      updatedAt: params.updatedAt,
    },
  };
}

async function runCleanups(cleanups: Cleanup[]): Promise<void> {
  for (const cleanup of cleanups.reverse()) {
    await cleanup().catch(() => undefined);
  }
}

test.describe('TC-AI-CAT-7505: catalog AI mutation tools persist price updates', () => {
  test('single price-only confirm updates unit_price_gross without bumping product updated_at', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);
      const { productId, priceId, product, price } = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'SINGLE',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });

      const pendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 12.5, currencyCode: currency.code, priceKindId },
        },
        fieldDiff: [
          makePriceDiffEntry({
            priceId,
            priceKindId,
            currencyCode: currency.code,
            beforeAmount: '10',
            afterAmount: '12.5',
            updatedAt: price.version,
          }),
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(confirm.status()).toBe(200);
      const body = await readJsonSafe<ConfirmResponse>(confirm);
      expect(body?.ok).toBe(true);
      expect(body?.pendingAction?.status).toBe('confirmed');

      const afterPrice = await readPriceRow(priceId);
      expect(Number(afterPrice.unitPriceGross)).toBe(12.5);
      const afterProduct = await readProductRow(productId);
      expect(afterProduct.version).toBe(product.version);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('single title+price confirm updates both product title and unit_price_gross', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 Combo ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);
      const { productId, priceId, product, price } = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'COMBO',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });

      const nextTitle = `AI Combo Title ${stamp}`;
      const pendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          title: nextTitle,
          price: { amount: 15.25, currencyCode: currency.code, priceKindId },
        },
        fieldDiff: [
          { field: 'title', before: product.title, after: nextTitle },
          makePriceDiffEntry({
            priceId,
            priceKindId,
            currencyCode: currency.code,
            beforeAmount: '10',
            afterAmount: '15.25',
            updatedAt: price.version,
          }),
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(confirm.status()).toBe(200);
      const body = await readJsonSafe<ConfirmResponse>(confirm);
      expect(body?.ok).toBe(true);
      expect(body?.pendingAction?.status).toBe('confirmed');
      expect((await readProductRow(productId)).title).toBe(nextTitle);
      expect(Number((await readPriceRow(priceId)).unitPriceGross)).toBe(15.25);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('single confirm rejects out-of-scope currency with failed status and keeps price unchanged', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 Base ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const otherCurrency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 OOS ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', otherCurrency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);
      const { productId, priceId, product } = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'OOS',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });

      const pendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 12.5, currencyCode: otherCurrency.code, priceKindId },
        },
        fieldDiff: [
          {
            field: 'price',
            after: { amount: 12.5, currencyCode: otherCurrency.code, priceKindId },
          },
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(confirm.status()).toBe(500);
      const body = await readJsonSafe<ConfirmResponse>(confirm);
      expect(body?.error ?? '').toContain('not configured for product');
      expect(Number((await readPriceRow(priceId)).unitPriceGross)).toBe(10);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('single confirm creates a new base price and updates excluding-tax net prices', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 Net ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const netKindId = await createPriceKindFixture(request, adminToken, `net_${stamp}`, cleanups, 'excluding-tax');
      const productId = await createProductFixture(request, adminToken, {
        title: `IT 7505 CREATE ${stamp}`,
        sku: `IT-7505-CREATE-${stamp}`,
      });
      cleanups.push(() => deleteCatalogProductIfExists(request, adminToken, productId));
      const product = await readProductRow(productId);

      const createPendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 19.99, currencyCode: currency.code, priceKindId: netKindId },
        },
        fieldDiff: [
          {
            field: 'price',
            before: null,
            after: {
              priceId: null,
              priceKindId: netKindId,
              currencyCode: currency.code,
              mode: 'net',
              amount: '19.99',
              updatedAt: null,
            },
          },
        ],
      });
      cleanups.push(() => deletePendingAction(createPendingId));

      const createConfirm = await apiRequest(request, 'POST', `${ACTIONS}/${createPendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(createConfirm.status()).toBe(200);
      expect((await readJsonSafe<ConfirmResponse>(createConfirm))?.ok).toBe(true);

      const createdPrice = await withClient(async (client) => {
        const res = await client.query<{ id: string; unit_price_net: string | null; updated_at: Date }>(
          'select id, unit_price_net, updated_at from catalog_product_variant_prices where product_id = $1 and price_kind_id = $2',
          [productId, netKindId],
        );
        return res.rows[0] ?? null;
      });
      expect(createdPrice).toBeTruthy();
      cleanups.push(() => deleteGeneralEntityIfExists(request, adminToken, '/api/catalog/prices', createdPrice!.id));
      expect(Number(createdPrice!.unit_price_net)).toBe(19.99);

      const updatePendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 15.25, currencyCode: currency.code, priceKindId: netKindId },
        },
        fieldDiff: [
          {
            field: 'price',
            before: {
              priceId: createdPrice!.id,
              priceKindId: netKindId,
              currencyCode: currency.code,
              mode: 'net',
              amount: '19.99',
              updatedAt: new Date(createdPrice!.updated_at).toISOString(),
            },
            after: {
              priceId: createdPrice!.id,
              priceKindId: netKindId,
              currencyCode: currency.code,
              mode: 'net',
              amount: '15.25',
              updatedAt: new Date(createdPrice!.updated_at).toISOString(),
            },
          },
        ],
      });
      cleanups.push(() => deletePendingAction(updatePendingId));

      const updateConfirm = await apiRequest(request, 'POST', `${ACTIONS}/${updatePendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(updateConfirm.status()).toBe(200);
      expect((await readJsonSafe<ConfirmResponse>(updateConfirm))?.ok).toBe(true);
      expect(Number((await readPriceRow(createdPrice!.id)).unitPriceNet)).toBe(15.25);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('non-superadmin multi-org admin updates price in selected non-home organization', async ({ request }) => {
    test.slow();
    const stamp = randomUUID().slice(0, 8);
    const actor = await createMultiOrgAdmin(request, {
      label: `7505-multiorg-${stamp}`,
      features: [
        'ai_assistant.view',
        'catalog.products.view',
        'catalog.products.manage',
        'catalog.pricing.manage',
        'catalog.settings.manage',
        'currencies.view',
        'currencies.manage',
        'dictionaries.view',
      ],
    });
    const cleanups: Cleanup[] = [() => actor.cleanup()];
    try {
      expect(actor.otherOrgId).toBeTruthy();
      const orgHeaders = actor.selectedOrgHeaders;
      const currencyCode = 'Q' + randomUUID().replace(/-/g, '').slice(0, 2).split('').map((ch) =>
        String.fromCharCode(65 + (parseInt(ch, 16) % 26)),
      ).join('');
      const currencyRes = await apiRequest(request, 'POST', '/api/currencies/currencies', {
        token: actor.token,
        headers: orgHeaders,
        data: {
          organizationId: actor.otherOrgId,
          tenantId: actor.tenantId,
          code: currencyCode,
          name: `QA 7505 Multi ${stamp}`,
          isActive: true,
          decimalPlaces: 2,
        },
      });
      expect([200, 201]).toContain(currencyRes.status());
      const currencyBody = await readJsonSafe<{ id?: string }>(currencyRes);
      if (currencyBody?.id) {
        cleanups.push(() => deleteCurrenciesEntityIfExists(request, actor.token, '/api/currencies/currencies', currencyBody.id!, { headers: orgHeaders }));
      }
      const priceKindId = await createPriceKindFixture(request, actor.token, `mo_${stamp}`, cleanups, 'including-tax', orgHeaders);
      const productRes = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: actor.token,
        headers: orgHeaders,
        data: {
          title: `IT 7505 MULTI ${stamp}`,
          sku: `IT-7505-MULTI-${stamp}`,
          description: 'Multi-org price update regression test product description.',
        },
      });
      expect(productRes.status()).toBe(201);
      const productId = expectId((await readJsonSafe<{ id?: string }>(productRes))?.id, 'multi-org product id');
      cleanups.push(() => apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, { token: actor.token, headers: orgHeaders }).then(() => undefined));

      const priceRes = await apiRequest(request, 'POST', '/api/catalog/prices', {
        token: actor.token,
        headers: orgHeaders,
        data: { productId, priceKindId, currencyCode, unitPriceGross: 10 },
      });
      expect(priceRes.status()).toBe(201);
      const priceId = expectId((await readJsonSafe<{ id?: string }>(priceRes))?.id, 'multi-org price id');
      cleanups.push(() => apiRequest(request, 'DELETE', `/api/catalog/prices?id=${encodeURIComponent(priceId)}`, { token: actor.token, headers: orgHeaders }).then(() => undefined));

      const product = await readProductRow(productId);
      const price = await readPriceRow(priceId);
      const pendingId = await seedPendingAction({
        tenantId: actor.tenantId,
        organizationId: actor.otherOrgId,
        createdByUserId: actor.userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 21.5, currencyCode, priceKindId },
        },
        fieldDiff: [
          makePriceDiffEntry({
            priceId,
            priceKindId,
            currencyCode,
            beforeAmount: '10',
            afterAmount: '21.5',
            updatedAt: price.version,
          }),
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: actor.token,
        headers: orgHeaders,
        data: {},
      });
      expect(confirm.status()).toBe(200);
      expect((await readJsonSafe<ConfirmResponse>(confirm))?.ok).toBe(true);
      expect(Number((await readPriceRow(priceId)).unitPriceGross)).toBe(21.5);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('single confirm fails closed for a user with catalog.products.manage but without catalog.pricing.manage', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 ACL ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);
      const { productId, priceId, product, price } = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'ACL',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });

      const roleName = `qa_7505_noprice_${stamp}`;
      const roleId = await createRoleFixture(request, adminToken, { name: roleName, tenantId });
      cleanups.push(() => deleteRoleIfExists(request, adminToken, roleId));
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['ai_assistant.view', 'catalog.products.view', 'catalog.products.manage'],
        organizations: [organizationId],
      });

      const email = `qa-7505-${stamp}@example.com`;
      const password = `Qa7505!${stamp}Ab1`;
      const narrowUserId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId,
        roles: [roleName],
        name: `QA 7505 Narrow ${stamp}`,
      });
      cleanups.push(() => deleteUserIfExists(request, adminToken, narrowUserId));

      const loginRes = await postForm(request, '/api/auth/login', { email, password });
      expect(loginRes.status()).toBe(200);
      const narrowToken = expectId(
        (await readJsonSafe<{ token?: string }>(loginRes))?.token,
        'narrow user login should return token',
      );

      const pendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: narrowUserId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 12.5, currencyCode: currency.code, priceKindId },
        },
        fieldDiff: [
          makePriceDiffEntry({
            priceId,
            priceKindId,
            currencyCode: currency.code,
            beforeAmount: '10',
            afterAmount: '12.5',
            updatedAt: price.version,
          }),
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: narrowToken,
        data: {},
      });
      const body = await readJsonSafe<ConfirmResponse>(confirm);
      expect(confirm.status()).toBe(500);
      expect(body?.error ?? '').toContain('catalog.pricing.manage');
      expect(Number((await readPriceRow(priceId)).unitPriceGross)).toBe(10);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('single confirm rejects concurrent price edit with 412 schema_drift and keeps newer price', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);
      const { productId, priceId, product, price } = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'CONFLICT',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });

      const pendingId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: SINGLE_TOOL,
        targetRecordId: productId,
        recordVersion: product.version,
        normalizedInput: {
          productId,
          price: { amount: 12.5, currencyCode: currency.code, priceKindId },
        },
        fieldDiff: [
          makePriceDiffEntry({
            priceId,
            priceKindId,
            currencyCode: currency.code,
            beforeAmount: '10',
            afterAmount: '12.5',
            updatedAt: price.version,
          }),
        ],
      });
      cleanups.push(() => deletePendingAction(pendingId));

      const concurrentEdit = await apiRequest(request, 'PUT', '/api/catalog/prices', {
        token: adminToken,
        data: { id: priceId, unitPriceGross: 18 },
      });
      expect(concurrentEdit.ok()).toBeTruthy();

      const confirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(confirm.status()).toBe(412);
      const body = await readJsonSafe<ConfirmResponse>(confirm);
      expect(body?.code).toBe('schema_drift');
      expect(Number((await readPriceRow(priceId)).unitPriceGross)).toBe(18);
    } finally {
      await runCleanups(cleanups);
    }
  });

  test('bulk confirm updates valid title+price rows, isolates invalid-currency rows, and fails when every row fails', async ({ request }) => {
    test.slow();
    const adminToken = await getAuthToken(request, 'admin');
    const { tenantId, organizationId, userId } = getTokenScope(adminToken);
    const stamp = randomUUID().slice(0, 8);
    const cleanups: Cleanup[] = [];
    try {
      const currency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', currency.id));
      const otherCurrency = await createRandomCurrencyFixture(request, adminToken, { name: `QA 7505 Other ${stamp}`, decimalPlaces: 2 });
      cleanups.push(() => deleteCurrenciesEntityIfExists(request, adminToken, '/api/currencies/currencies', otherCurrency.id));
      const priceKindId = await createPriceKindFixture(request, adminToken, stamp, cleanups);

      const itemA = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'BULKA',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 10,
        cleanups,
      });
      const itemB = await createProductAndPrice({
        request,
        token: adminToken,
        label: 'BULKB',
        stamp,
        priceKindId,
        currencyCode: currency.code,
        unitPriceGross: 20,
        cleanups,
      });

      const newTitleA = `AI Title A ${stamp}`;
      const newTitleB = `AI Title B ${stamp}`;
      const pendingPartialId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: BULK_TOOL,
        normalizedInput: {
          records: [
            {
              recordId: itemA.productId,
              title: newTitleA,
              price: { amount: 14.75, currencyCode: currency.code, priceKindId },
            },
            {
              recordId: itemB.productId,
              title: newTitleB,
              price: { amount: 30, currencyCode: otherCurrency.code, priceKindId },
            },
          ],
        },
        records: [
          {
            recordId: itemA.productId,
            entityType: 'catalog.product',
            label: itemA.product.title,
            recordVersion: itemA.product.version,
            fieldDiff: [
              { field: 'title', before: itemA.product.title, after: newTitleA },
              makePriceDiffEntry({
                priceId: itemA.priceId,
                priceKindId,
                currencyCode: currency.code,
                beforeAmount: '10',
                afterAmount: '14.75',
                updatedAt: itemA.price.version,
              }),
            ],
          },
          {
            recordId: itemB.productId,
            entityType: 'catalog.product',
            label: itemB.product.title,
            recordVersion: itemB.product.version,
            fieldDiff: [
              { field: 'title', before: itemB.product.title, after: newTitleB },
              {
                field: 'price',
                after: { amount: 30, currencyCode: otherCurrency.code, priceKindId },
              },
            ],
          },
        ],
      });
      cleanups.push(() => deletePendingAction(pendingPartialId));

      const partialConfirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingPartialId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(partialConfirm.status()).toBe(200);
      const partialBody = await readJsonSafe<ConfirmResponse>(partialConfirm);
      expect(partialBody?.ok).toBe(true);
      expect(partialBody?.pendingAction?.status).toBe('confirmed');
      expect(partialBody?.pendingAction?.failedRecords?.map((r) => [r.recordId, r.error.code])).toEqual([
        [itemB.productId, 'currency_out_of_scope'],
      ]);
      expect((await readProductRow(itemA.productId)).title).toBe(newTitleA);
      expect(Number((await readPriceRow(itemA.priceId)).unitPriceGross)).toBe(14.75);
      expect((await readProductRow(itemB.productId)).title).toBe(itemB.product.title);
      expect(Number((await readPriceRow(itemB.priceId)).unitPriceGross)).toBe(20);

      const pendingAllFailId = await seedPendingAction({
        tenantId,
        organizationId: organizationId || null,
        createdByUserId: userId,
        toolName: BULK_TOOL,
        normalizedInput: {
          records: [
            {
              recordId: itemB.productId,
              title: newTitleB,
              price: { amount: 30, currencyCode: otherCurrency.code, priceKindId },
            },
          ],
        },
        records: [
          {
            recordId: itemB.productId,
            entityType: 'catalog.product',
            label: itemB.product.title,
            recordVersion: itemB.product.version,
            fieldDiff: [
              { field: 'title', before: itemB.product.title, after: newTitleB },
              {
                field: 'price',
                after: { amount: 30, currencyCode: otherCurrency.code, priceKindId },
              },
            ],
          },
        ],
      });
      cleanups.push(() => deletePendingAction(pendingAllFailId));

      const failConfirm = await apiRequest(request, 'POST', `${ACTIONS}/${pendingAllFailId}/confirm`, {
        token: adminToken,
        data: {},
      });
      expect(failConfirm.status()).toBe(200);
      const failBody = await readJsonSafe<ConfirmResponse>(failConfirm);
      expect(failBody?.ok).toBe(false);
      expect(failBody?.pendingAction?.status).toBe('failed');
      expect((await readProductRow(itemB.productId)).title).toBe(itemB.product.title);
      expect(Number((await readPriceRow(itemB.priceId)).unitPriceGross)).toBe(20);
    } finally {
      await runCleanups(cleanups);
    }
  });
});
