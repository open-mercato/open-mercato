import type { MoneyInput } from '@open-mercato/shared/lib/money';
import { createCurrencyFixture } from '@open-mercato/core/helpers/integration/currenciesFixtures';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api';
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures';
import { deleteSalesEntityIfExists } from '@open-mercato/core/helpers/integration/salesFixtures';
import { expectOperation, redoOk, undoOk } from '@open-mercato/core/helpers/integration/undoHarness';
import {
  PRICES_PATH,
  PRODUCTS_PATH,
  cleanupOmnibusTenantActor,
  createOmnibusProductFixture,
  createOmnibusTenantActor,
  createPriceFixture,
  createPriceKindFixture,
  createSalesChannelFixture,
  deleteEntityIfExists,
  deleteSalesChannelIfExists,
  fetchOmnibusPreview,
  insertPriceHistoryRows,
  patchOmnibusConfig,
  readPriceKindCode,
  runOmnibusBackfillCli,
  uniqueStamp,
  type OmnibusTenantActor,
} from '../../catalog/__integration__/omnibusHelpers';

/**
 * TC-SALES-045: order lines freeze the Omnibus reference price they were sold with.
 * Source: `.ai/specs/2026-06-30-omnibus-price-tracking.md` — Phase 5 (six immutable snapshot
 * values on `sales_order_lines` / `sales_quote_lines`, captured on line creation through the
 * optional `catalogOmnibusService`, never recomputed on edit; `is_personalized` disclosure).
 *
 * Scenario (lookback 30 days, channel mapped to PL): history 110.00 (40 days ago), 95.00 (20 days
 * ago), 120.00 (10 days ago), then a promotion to 80.00 starting 5 minutes ago. A line priced from
 * that price row is created with the order and another one through the line upsert route; both
 * carry reference 95.00 and `announced_promotion`. After Omnibus is disabled, editing a line keeps
 * its snapshot, while a line added afterwards has none.
 */
const ACTOR_FEATURES = ['catalog.*', 'sales.*', 'currencies.*', 'audit_logs.undo_self', 'audit_logs.redo_self'];
const DAY_MS = 24 * 60 * 60 * 1000;
const currencyCode = 'XTS';
const ORDER_LINES_PATH = '/api/sales/order-lines';
const QUOTE_LINES_PATH = '/api/sales/quote-lines';

type OrderLineRow = {
  id: string;
  name?: string | null;
  omnibus_reference_net?: MoneyInput | null;
  omnibus_reference_gross?: MoneyInput | null;
  omnibus_promotion_anchor_at?: string | null;
  omnibus_applicability_reason?: string | null;
  is_personalized?: boolean | null;
  personalization_reason?: string | null;
};

async function readOrderLines(
  request: APIRequestContext,
  token: string,
  documentId: string,
  path = ORDER_LINES_PATH,
): Promise<OrderLineRow[]> {
  const queryKey = path === QUOTE_LINES_PATH ? 'quoteId' : 'orderId';
  const response = await apiRequest(
    request,
    'GET',
    `${path}?${queryKey}=${encodeURIComponent(documentId)}&pageSize=50`,
    { token },
  );
  expect(response.status()).toBe(200);
  return (await readJsonSafe<{ items?: OrderLineRow[] }>(response))?.items ?? [];
}

function referenceGross(line: OrderLineRow | undefined): number | null {
  const value = line?.omnibus_reference_gross;
  return value === null || value === undefined ? null : Number(value.amount);
}

function frozenSnapshot(line: OrderLineRow | undefined) {
  expect(line).toBeTruthy();
  return {
    id: line?.id,
    net: line?.omnibus_reference_net,
    gross: line?.omnibus_reference_gross,
    anchor: line?.omnibus_promotion_anchor_at,
    applicability: line?.omnibus_applicability_reason,
    personalized: line?.is_personalized,
    personalization: line?.personalization_reason,
  };
}

test.describe('TC-SALES-045: Omnibus snapshot on order lines', () => {
  test.describe.configure({ timeout: 240_000 });

  for (const kind of ['order', 'quote'] as const) {
    for (const change of ['disabled', 'history changed'] as const) {
      test(`whole ${kind} create undo redo preserves exact snapshots and IDs after ${change}`, async ({ request }) => {
        const superadminToken = await getAuthToken(request, 'superadmin');
        const stamp = uniqueStamp();
        let actor: OmnibusTenantActor | null = null;
        let currencyId: string | null = null;
        let channelId: string | null = null;
        let productId: string | null = null;
        let priceKindId: string | null = null;
        let priceId: string | null = null;
        let documentId: string | null = null;
        const path = `/api/sales/${kind}s`;
        const linesPath = kind === 'order' ? ORDER_LINES_PATH : QUOTE_LINES_PATH;
        try {
          actor = await createOmnibusTenantActor(request, superadminToken, stamp, ACTOR_FEATURES);
          const token = actor.token;
          currencyId = await createCurrencyFixture(request, token, { code: currencyCode, name: 'Omnibus test currency' });
          channelId = await createSalesChannelFixture(request, token, stamp);
          priceKindId = await createPriceKindFixture(request, token, { stamp, suffix: `create-${kind}` });
          productId = await createOmnibusProductFixture(request, token, stamp);
          priceId = await createPriceFixture(request, token, { currencyCode, productId, priceKindId, channelId, unitPriceNet: 120, unitPriceGross: 120 });
          const now = Date.now();
          const baseRow = {
            tenantId: actor.tenantId, organizationId: actor.organizationId, priceId, productId,
            channelId, priceKindId, priceKindCode: await readPriceKindCode(priceKindId), currencyCode, taxRate: '0',
          };
          const referenceNet = '77.2358491234567891234';
          const referenceGross = '95.1234567890123456789';
          await insertPriceHistoryRows([
            { ...baseRow, unitPriceNet: '110', unitPriceGross: '110', recordedAt: new Date(now - 40 * DAY_MS), changeType: 'create' },
            { ...baseRow, unitPriceNet: referenceNet, unitPriceGross: referenceGross, recordedAt: new Date(now - 20 * DAY_MS), changeType: 'update' },
            { ...baseRow, unitPriceNet: '120', unitPriceGross: '120', recordedAt: new Date(now - 10 * DAY_MS), changeType: 'update' },
          ]);
          const startsAt = new Date(now - 5 * 60 * 1000).toISOString();
          const promotion = await apiRequest(request, 'PUT', PRICES_PATH, {
            token, data: { id: priceId, productId, priceKindId, channelId, currencyCode, unitPriceNet: 80, unitPriceGross: 80, startsAt },
          });
          expect(promotion.status()).toBe(200);
          expect(runOmnibusBackfillCli({ tenantId: actor.tenantId, channelId })).toContain('[omnibus:backfill] Complete');
          expect((await patchOmnibusConfig(request, token, {
            enabled: true, enabledCountryCodes: ['PL'], lookbackDays: 30,
            channels: { [channelId]: { presentedPriceKindId: priceKindId, countryCode: 'PL' } },
          })).status).toBe(200);
          const created = await apiRequest(request, 'POST', path, { token, data: {
            currencyCode, channelId,
            lines: [
              { name: `priced ${stamp}`, lineNumber: 9, productId, priceId, quantity: 1, currencyCode, unitPriceNet: 80, unitPriceGross: 80 },
              { name: `manual ${stamp}`, lineNumber: 2, quantity: 1, currencyCode, unitPriceNet: 40, unitPriceGross: 40 },
            ],
          } });
          expect(created.status(), await created.text()).toBe(201);
          documentId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'created document id');
          const operation = expectOperation(created, `whole ${kind} creation`);
          const original = await readOrderLines(request, token, documentId, linesPath);
          const priced = original.find((line) => line.name === `priced ${stamp}`);
          expect(priced?.omnibus_reference_net).toEqual({ amount: referenceNet, currencyCode });
          expect(priced?.omnibus_reference_gross).toEqual({ amount: referenceGross, currencyCode });
          expect(typeof priced?.omnibus_promotion_anchor_at).toBe('string');
          expect(Date.parse(priced?.omnibus_promotion_anchor_at ?? '')).toBe(Date.parse(startsAt));
          expect(priced?.omnibus_applicability_reason).toBe('announced_promotion');
          expect(priced?.is_personalized).toBe(false);
          expect(priced?.personalization_reason).toBeNull();
          await undoOk(request, token, operation.undoToken, `whole ${kind} creation`);
          expect(await readOrderLines(request, token, documentId, linesPath)).toEqual([]);
          expect((await patchOmnibusConfig(request, token, { enabled: false })).status).toBe(200);
          if (change === 'history changed') {
            await insertPriceHistoryRows([{ ...baseRow, unitPriceNet: '1', unitPriceGross: '2', recordedAt: new Date(now - DAY_MS), changeType: 'update' }]);
            expect((await patchOmnibusConfig(request, token, { enabled: true })).status).toBe(200);
            const preview = await fetchOmnibusPreview(request, token, { productId, priceKindId, channelId, currencyCode });
            expect(preview.status, preview.text).toBe(200);
            expect(preview.body?.lowestPriceGross).toBe('2.0000');
          }
          const replayed = await redoOk(request, token, operation.logId, `whole ${kind} creation`);
          const restored = await readOrderLines(request, token, documentId, linesPath);
          expect(restored.map(frozenSnapshot)).toEqual(original.map(frozenSnapshot));
          expect(restored.map((line) => ({ id: line.id, name: line.name }))).toEqual(original.map((line) => ({ id: line.id, name: line.name })));
          expect(replayed.undoToken).toBeTruthy();
          await undoOk(request, token, replayed.undoToken!, `replayed whole ${kind} creation`);
          expect(await readOrderLines(request, token, documentId, linesPath)).toEqual([]);
        } finally {
          if (actor) {
            if (documentId) await deleteSalesEntityIfExists(request, actor.token, path, documentId);
            await deleteEntityIfExists(request, actor.token, PRICES_PATH, priceId);
            await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, productId);
            await deleteEntityIfExists(request, actor.token, '/api/catalog/price-kinds', priceKindId);
            await deleteSalesChannelIfExists(request, actor.token, channelId);
            await deleteEntityIfExists(request, actor.token, '/api/currencies/currencies', currencyId);
          }
          await cleanupOmnibusTenantActor(request, superadminToken, actor);
        }
      });
    }
  }

  [1, 2].forEach((firstPosition) => test(`captures the reference price and replays bulk insertion at ${firstPosition} then 1`, async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    let actor: OmnibusTenantActor | null = null;
    let currencyId: string | null = null;
    let channelId: string | null = null;
    let productId: string | null = null;
    let priceKindId: string | null = null;
    let priceId: string | null = null;
    let orderId: string | null = null;
    try {
      actor = await createOmnibusTenantActor(request, superadminToken, stamp, ACTOR_FEATURES);
      const token = actor.token;
      currencyId = await createCurrencyFixture(request, token, { code: currencyCode, name: 'Omnibus test currency' });
      channelId = await createSalesChannelFixture(request, token, stamp);
      priceKindId = await createPriceKindFixture(request, token, { stamp, suffix: 'line' });
      productId = await createOmnibusProductFixture(request, token, stamp);
      priceId = await createPriceFixture(request, token, { currencyCode,
        productId,
        priceKindId,
        channelId,
        unitPriceNet: 97.561,
        unitPriceGross: 120,
      });
      const now = Date.now();
      const priceKindCode = await readPriceKindCode(priceKindId);
      const baseRow = {
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId,
        productId,
        channelId,
        priceKindId,
        priceKindCode,
        currencyCode,
        taxRate: '23.0000',
      };
      await insertPriceHistoryRows([
        { ...baseRow, unitPriceNet: '89.4309', unitPriceGross: '110.0000', recordedAt: new Date(now - 40 * DAY_MS), changeType: 'create' },
        { ...baseRow, unitPriceNet: '77.2358', unitPriceGross: '95.0000', recordedAt: new Date(now - 20 * DAY_MS), changeType: 'update' },
        { ...baseRow, unitPriceNet: '97.5610', unitPriceGross: '120.0000', recordedAt: new Date(now - 10 * DAY_MS), changeType: 'update' },
      ]);
      const promotionStartsAt = new Date(now - 5 * 60 * 1000).toISOString();
      const promotion = await apiRequest(request, 'PUT', PRICES_PATH, {
        token,
        data: {
          id: priceId,
          productId,
          priceKindId,
          currencyCode,
          channelId,
          unitPriceNet: 65.0407,
          unitPriceGross: 80,
          startsAt: promotionStartsAt,
        },
      });
      expect(promotion.status(), `promotion update should succeed (${await promotion.text()})`).toBe(200);

      const backfillOutput = runOmnibusBackfillCli({ tenantId: actor.tenantId, channelId });
      expect(backfillOutput).toContain('[omnibus:backfill] Complete');
      const enabled = await patchOmnibusConfig(request, token, {
        enabled: true,
        enabledCountryCodes: ['PL'],
        lookbackDays: 30,
        channels: { [channelId]: { presentedPriceKindId: priceKindId, countryCode: 'PL' } },
      });
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);

      const pricedLine = (name: string) => ({
        currencyCode,
        quantity: 1,
        name,
        productId,
        priceId,
        unitPriceNet: 65.0407,
        unitPriceGross: 80,
      });
      const orderResponse = await apiRequest(request, 'POST', '/api/sales/orders', {
        token,
        data: { currencyCode, lines: [pricedLine(`QA OMNI created ${stamp}`)] },
      });
      expect(orderResponse.status(), `order create should be 201 (${await orderResponse.text()})`).toBe(201);
      orderId = expectId((await readJsonSafe<{ id?: string }>(orderResponse))?.id, 'order id');

      const upserted = await apiRequest(request, 'POST', ORDER_LINES_PATH, {
        token,
        data: { orderId, ...pricedLine(`QA OMNI upserted ${stamp}`) },
      });
      expect(upserted.status(), `line upsert should be 201 (${await upserted.text()})`).toBe(201);

      const upsertOperation = expectOperation(upserted, 'order-line creation');
      const originalUpsert = (await readOrderLines(request, token, orderId)).find((line) => line.name === `QA OMNI upserted ${stamp}`);
      await undoOk(request, token, upsertOperation.undoToken, 'order-line creation');
      expect((await patchOmnibusConfig(request, token, { enabled: false })).status).toBe(200);
      await redoOk(request, token, upsertOperation.logId, 'order-line creation');
      expect(frozenSnapshot((await readOrderLines(request, token, orderId)).find((line) => line.id === originalUpsert?.id))).toEqual(frozenSnapshot(originalUpsert));
      expect((await patchOmnibusConfig(request, token, { enabled: true })).status).toBe(200);

      const beforeBatch = await readOrderLines(request, token, orderId);
      const bulkUpserted = await apiRequest(request, 'POST', '/api/sales/order-lines/batch', {
        token,
        data: { orderId, lines: [
          { ...pricedLine(`QA OMNI bulk ${stamp}`), lineNumber: firstPosition },
          { ...pricedLine(`QA OMNI bulk second ${stamp}`), lineNumber: 1 },
        ] },
      });
      expect(bulkUpserted.status(), `bulk line create should be 200 (${await bulkUpserted.text()})`).toBe(200);

      const bulkResult = await readJsonSafe<{ lineIds?: string[] }>(bulkUpserted);
      const bulkOperation = expectOperation(bulkUpserted, 'batch line creation');
      const captured = await readOrderLines(request, token, orderId);
      const expectedNames = beforeBatch.map((line) => line.name);
      expectedNames.splice(firstPosition - 1, 0, `QA OMNI bulk ${stamp}`);
      expectedNames.unshift(`QA OMNI bulk second ${stamp}`);
      expect(captured.map((line) => line.name)).toEqual(expectedNames);
      expect(bulkResult?.lineIds).toEqual([
        captured.find((line) => line.name === `QA OMNI bulk ${stamp}`)?.id,
        captured.find((line) => line.name === `QA OMNI bulk second ${stamp}`)?.id,
      ]);
      const createdLine = captured.find((line) => line.name === `QA OMNI created ${stamp}`);
      const upsertedLine = captured.find((line) => line.name === `QA OMNI upserted ${stamp}`);
      const bulkLine = captured.find((line) => line.name === `QA OMNI bulk ${stamp}`);
      for (const line of [createdLine, upsertedLine, bulkLine]) {
        expect(line, 'line should be listed').toBeTruthy();
        expect(referenceGross(line)).toBe(95);
        expect(line?.omnibus_applicability_reason).toBe('announced_promotion');
        expect(line?.omnibus_promotion_anchor_at && new Date(line.omnibus_promotion_anchor_at).toISOString()).toBe(
          promotionStartsAt,
        );
        expect(line?.is_personalized).toBe(false);
        expect(line?.personalization_reason ?? null).toBeNull();
      }

      const disabled = await patchOmnibusConfig(request, token, { enabled: false });
      expect(disabled.status, JSON.stringify(disabled.body)).toBe(200);

      await undoOk(request, token, bulkOperation.undoToken, 'batch line creation');
      expect((await readOrderLines(request, token, orderId)).some((line) => line.name?.startsWith('QA OMNI bulk '))).toBe(false);
      await redoOk(request, token, bulkOperation.logId, 'batch line creation');
      const restoredBatch = await readOrderLines(request, token, orderId);
      expect(restoredBatch.map((line) => ({ id: line.id, name: line.name })))
        .toEqual(captured.map((line) => ({ id: line.id, name: line.name })));
      for (const original of captured.filter((line) => line.name?.startsWith('QA OMNI bulk '))) {
        expect(frozenSnapshot(restoredBatch.find((line) => line.id === original.id))).toEqual(frozenSnapshot(original));
      }

      const edited = await apiRequest(request, 'PUT', ORDER_LINES_PATH, {
        token,
        data: { id: createdLine?.id, orderId, ...pricedLine(`QA OMNI created ${stamp}`), quantity: 3 },
      });
      expect(edited.status(), `line update should succeed (${await edited.text()})`).toBe(200);
      const afterDisable = await apiRequest(request, 'POST', ORDER_LINES_PATH, {
        token,
        data: { orderId, ...pricedLine(`QA OMNI after disable ${stamp}`) },
      });
      expect(afterDisable.status(), `line upsert should be 201 (${await afterDisable.text()})`).toBe(201);

      const final = await readOrderLines(request, token, orderId);
      const editedLine = final.find((line) => line.id === createdLine?.id);
      expect(referenceGross(editedLine), 'an edit never recomputes the snapshot').toBe(95);
      expect(editedLine?.omnibus_applicability_reason).toBe('announced_promotion');
      const lateLine = final.find((line) => line.name === `QA OMNI after disable ${stamp}`);
      expect(lateLine, 'line added after disabling should be listed').toBeTruthy();
      expect(referenceGross(lateLine), 'Omnibus disabled -> no snapshot').toBeNull();
      expect(lateLine?.omnibus_applicability_reason ?? null).toBeNull();
    } finally {
      if (actor) {
        await deleteSalesEntityIfExists(request, actor.token, '/api/sales/orders', orderId);
        await deleteEntityIfExists(request, actor.token, PRICES_PATH, priceId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, productId);
        await deleteEntityIfExists(request, actor.token, '/api/catalog/price-kinds', priceKindId);
        await deleteSalesChannelIfExists(request, actor.token, channelId);
        await deleteEntityIfExists(request, actor.token, '/api/currencies/currencies', currencyId);
      }
      await cleanupOmnibusTenantActor(request, superadminToken, actor);
    }
  }));

  test('freezes the reference on quote lines and carries it through edit, undo/redo and conversion', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin');
    const stamp = uniqueStamp();
    let actor: OmnibusTenantActor | null = null;
    let currencyId: string | null = null;
    let channelId: string | null = null;
    let productId: string | null = null;
    let priceKindId: string | null = null;
    let priceId: string | null = null;
    let quoteId: string | null = null;
    let orderId: string | null = null;
    try {
      actor = await createOmnibusTenantActor(request, superadminToken, stamp, ACTOR_FEATURES);
      const token = actor.token;
      currencyId = await createCurrencyFixture(request, token, { code: currencyCode, name: 'Omnibus test currency' });
      channelId = await createSalesChannelFixture(request, token, stamp);
      priceKindId = await createPriceKindFixture(request, token, { stamp, suffix: 'quote' });
      productId = await createOmnibusProductFixture(request, token, stamp);
      priceId = await createPriceFixture(request, token, { currencyCode,
        productId,
        priceKindId,
        channelId,
        unitPriceNet: 97.561,
        unitPriceGross: 120,
      });
      const now = Date.now();
      const priceKindCode = await readPriceKindCode(priceKindId);
      const baseRow = {
        tenantId: actor.tenantId,
        organizationId: actor.organizationId,
        priceId,
        productId,
        channelId,
        priceKindId,
        priceKindCode,
        currencyCode,
        taxRate: '23.0000',
      };
      await insertPriceHistoryRows([
        { ...baseRow, unitPriceNet: '89.4309', unitPriceGross: '110.0000', recordedAt: new Date(now - 40 * DAY_MS), changeType: 'create' },
        { ...baseRow, unitPriceNet: '77.2358', unitPriceGross: '95.0000', recordedAt: new Date(now - 20 * DAY_MS), changeType: 'update' },
        { ...baseRow, unitPriceNet: '97.5610', unitPriceGross: '120.0000', recordedAt: new Date(now - 10 * DAY_MS), changeType: 'update' },
      ]);
      const promotionStartsAt = new Date(now - 5 * 60 * 1000).toISOString();
      const promotion = await apiRequest(request, 'PUT', PRICES_PATH, {
        token,
        data: {
          id: priceId,
          productId,
          priceKindId,
          currencyCode,
          channelId,
          unitPriceNet: 65.0407,
          unitPriceGross: 80,
          startsAt: promotionStartsAt,
        },
      });
      expect(promotion.status(), `promotion update should succeed (${await promotion.text()})`).toBe(200);

      const backfillOutput = runOmnibusBackfillCli({ tenantId: actor.tenantId, channelId });
      expect(backfillOutput).toContain('[omnibus:backfill] Complete');
      const enabled = await patchOmnibusConfig(request, token, {
        enabled: true,
        enabledCountryCodes: ['PL'],
        lookbackDays: 30,
        channels: { [channelId]: { presentedPriceKindId: priceKindId, countryCode: 'PL' } },
      });
      expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);

      const pricedLine = (name: string, quantity = 1) => ({
        currencyCode,
        quantity,
        name,
        productId,
        priceId,
        unitPriceNet: 65.0407,
        unitPriceGross: 80,
      });
      const quoteResponse = await apiRequest(request, 'POST', '/api/sales/quotes', {
        token,
        data: { currencyCode, lines: [pricedLine(`QA OMNI quote ${stamp}`)] },
      });
      expect(quoteResponse.status(), `quote create should be 201 (${await quoteResponse.text()})`).toBe(201);
      quoteId = expectId((await readJsonSafe<{ id?: string }>(quoteResponse))?.id, 'quote id');

      const upserted = await apiRequest(request, 'POST', QUOTE_LINES_PATH, {
        token,
        data: { quoteId, ...pricedLine(`QA OMNI quote upserted ${stamp}`) },
      });
      expect(upserted.status(), `quote line upsert should be 201 (${await upserted.text()})`).toBe(201);
      const creationOperation = expectOperation(upserted, 'quote-line creation');
      const originalCreated = await readOrderLines(request, token, quoteId, QUOTE_LINES_PATH);
      await undoOk(request, token, creationOperation.undoToken, 'quote-line creation');
      expect((await patchOmnibusConfig(request, token, { enabled: false })).status).toBe(200);
      await redoOk(request, token, creationOperation.logId, 'quote-line creation');
      const replayedCreation = await readOrderLines(request, token, quoteId, QUOTE_LINES_PATH);
      for (const original of originalCreated) {
        expect(frozenSnapshot(replayedCreation.find((line) => line.id === original.id))).toEqual(frozenSnapshot(original));
      }
      expect((await patchOmnibusConfig(request, token, { enabled: true })).status).toBe(200);


      const created = await readOrderLines(request, token, quoteId, QUOTE_LINES_PATH);
      const createdLine = created.find((line) => line.name === `QA OMNI quote ${stamp}`);
      const upsertedLine = created.find((line) => line.name === `QA OMNI quote upserted ${stamp}`);
      for (const line of [createdLine, upsertedLine]) {
        expect(line, 'quote line should be listed').toBeTruthy();
        expect(referenceGross(line)).toBe(95);
        expect(line?.omnibus_applicability_reason).toBe('announced_promotion');
        expect(line?.is_personalized).toBe(false);
      }

      const edited = await apiRequest(request, 'PUT', QUOTE_LINES_PATH, {
        token,
        data: { id: upsertedLine?.id, quoteId, ...pricedLine(`QA OMNI quote upserted ${stamp}`, 3) },
      });
      expect(edited.status(), `quote line update should succeed (${await edited.text()})`).toBe(200);
      const editOperation = expectOperation(edited, 'quote line update');

      const undoLogId = await undoOk(request, token, editOperation.undoToken, 'quote line update');
      const afterUndo = await readOrderLines(request, token, quoteId, QUOTE_LINES_PATH);
      const undoneLine = afterUndo.find((line) => line.id === upsertedLine?.id);
      expect(undoneLine, 'undo restores the quote line').toBeTruthy();
      expect(referenceGross(undoneLine), 'undo keeps the captured reference').toBe(95);
      expect(undoneLine?.omnibus_applicability_reason).toBe('announced_promotion');

      await redoOk(request, token, undoLogId, 'quote line update');
      const afterRedo = await readOrderLines(request, token, quoteId, QUOTE_LINES_PATH);
      const redoneLine = afterRedo.find((line) => line.id === upsertedLine?.id);
      expect(redoneLine, 'redo re-applies the quote line edit').toBeTruthy();
      expect(referenceGross(redoneLine), 'redo keeps the captured reference').toBe(95);
      expect(redoneLine?.omnibus_applicability_reason).toBe('announced_promotion');
      expect(redoneLine?.omnibus_promotion_anchor_at && new Date(redoneLine.omnibus_promotion_anchor_at).toISOString()).toBe(
        promotionStartsAt,
      );

      const converted = await apiRequest(request, 'POST', '/api/sales/quotes/convert', {
        token,
        data: { quoteId },
      });
      expect(converted.status(), `quote conversion should succeed (${await converted.text()})`).toBe(200);
      orderId = expectId((await readJsonSafe<{ orderId?: string }>(converted))?.orderId, 'converted order id');

      const orderLines = await readOrderLines(request, token, orderId, ORDER_LINES_PATH);
      for (const quoteLine of afterRedo) {
        const orderLine = orderLines.find((line) => line.name === quoteLine.name);
        expect(orderLine, `converted order should mirror quote line ${quoteLine.name}`).toBeTruthy();
        expect(orderLine?.omnibus_reference_net).toEqual(quoteLine.omnibus_reference_net);
        expect(orderLine?.omnibus_reference_gross).toEqual(quoteLine.omnibus_reference_gross);
        expect(orderLine?.omnibus_promotion_anchor_at).toBe(quoteLine.omnibus_promotion_anchor_at);
        expect(orderLine?.omnibus_applicability_reason).toBe(quoteLine.omnibus_applicability_reason);
        expect(orderLine?.is_personalized).toBe(quoteLine.is_personalized);
        expect(orderLine?.personalization_reason).toBe(quoteLine.personalization_reason);
      }
    } finally {
      if (actor) {
        await deleteSalesEntityIfExists(request, actor.token, '/api/sales/orders', orderId);
        await deleteSalesEntityIfExists(request, actor.token, '/api/sales/quotes', quoteId);
        await deleteEntityIfExists(request, actor.token, PRICES_PATH, priceId);
        await deleteEntityIfExists(request, actor.token, PRODUCTS_PATH, productId);
        await deleteEntityIfExists(request, actor.token, '/api/catalog/price-kinds', priceKindId);
        await deleteSalesChannelIfExists(request, actor.token, channelId);
        await deleteEntityIfExists(request, actor.token, '/api/currencies/currencies', currencyId);
      }
      await cleanupOmnibusTenantActor(request, superadminToken, actor);
    }
  });
});
