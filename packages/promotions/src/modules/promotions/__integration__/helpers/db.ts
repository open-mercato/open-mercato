import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures';

/**
 * Direct-Postgres read helpers for the Phase 3 (Step 6.8) live specs.
 *
 * `promotion_usages`/`promotion_codes`/`promotion_code_reservations`/
 * `promotion_code_usages` carry fields (`effects_snapshot`, `reverted_at`, `used`,
 * `active`) no API route exposes — `usage/register` and `usage/revert` answer only
 * `{ ok, budgetExceeded }` / `{ ok, revertedCount }` (SPEC-055 §Cart-Facing Endpoints),
 * and no admin route lists `PromotionUsage` rows at all. Proving TC-PROM-023/024's
 * exact-row claims ("effects_snapshot", "total_discount_amount excluding
 * ADD_FREE_ITEM", "reverted_at set, never deleted") through the real HTTP route
 * therefore needs a direct read, same convention as `workflows/__integration__/helpers/
 * db.ts` and `shipping_carriers/__integration__/helpers/db.ts`.
 */

export type PromotionUsageRow = {
  id: string;
  organization_id: string;
  tenant_id: string;
  promotion_id: string;
  order_id: string;
  order_type: string;
  customer_id: string | null;
  currency: string;
  total_discount_amount: string;
  effects_snapshot: unknown;
  registered_at: string;
  reverted_at: string | null;
};

export async function readPromotionUsageRows(input: {
  promotionId: string;
  organizationId: string;
  tenantId: string;
  orderId: string;
}): Promise<PromotionUsageRow[]> {
  return withClient(async (client) => {
    const result = await client.query<PromotionUsageRow>(
      `select id, organization_id, tenant_id, promotion_id, order_id, order_type, customer_id,
              currency, total_discount_amount, effects_snapshot, registered_at, reverted_at
         from promotion_usages
        where promotion_id = $1 and organization_id = $2 and tenant_id = $3 and order_id = $4`,
      [input.promotionId, input.organizationId, input.tenantId, input.orderId],
    );
    return result.rows;
  });
}

export async function sumPromotionUsageInDb(input: {
  promotionId: string;
  organizationId: string;
  tenantId: string;
  currency: string;
}): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ total: string | null }>(
      `select coalesce(sum(total_discount_amount), 0)::text as total
         from promotion_usages
        where promotion_id = $1 and organization_id = $2 and tenant_id = $3 and currency = $4 and reverted_at is null`,
      [input.promotionId, input.organizationId, input.tenantId, input.currency],
    );
    return result.rows[0]?.total ?? '0';
  });
}

export async function deletePromotionUsageRowsInDb(promotionId: string | null): Promise<void> {
  if (!promotionId) return;
  await withClient(async (client) => {
    await client.query('delete from promotion_usages where promotion_id = $1', [promotionId]);
  });
}

export type PromotionCodeRow = {
  id: string;
  used: number;
  active: boolean;
  generated: number;
};

export async function readCodeRow(codeId: string): Promise<PromotionCodeRow | null> {
  return withClient(async (client) => {
    const result = await client.query<PromotionCodeRow>(
      'select id, used, active, generated from promotion_codes where id = $1',
      [codeId],
    );
    return result.rows[0] ?? null;
  });
}

export async function countCodeUsageRowsInDb(codeId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from promotion_code_usages where code_id = $1',
      [codeId],
    );
    return Number(result.rows[0]?.count ?? '0');
  });
}

export async function codeReservationExistsInDb(input: { codeId: string; cartId: string }): Promise<boolean> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      'select count(*)::text as count from promotion_code_reservations where code_id = $1 and cart_id = $2',
      [input.codeId, input.cartId],
    );
    return Number(result.rows[0]?.count ?? '0') > 0;
  });
}

export async function readCodeUsageRevertedAtForOrder(input: { codeId: string; orderId: string }): Promise<Array<string | null>> {
  return withClient(async (client) => {
    const result = await client.query<{ reverted_at: string | null }>(
      'select reverted_at from promotion_code_usages where code_id = $1 and order_id = $2 order by id',
      [input.codeId, input.orderId],
    );
    return result.rows.map((row) => row.reverted_at);
  });
}

export async function readSalesOrderStatusInDb(orderId: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ status: string | null }>('select status from sales_orders where id = $1', [orderId]);
    return result.rows[0]?.status ?? null;
  });
}

export async function deleteNotificationsForSourceInDb(input: { type: string; sourceEntityId: string | null }): Promise<void> {
  if (!input.sourceEntityId) return;
  await withClient(async (client) => {
    await client.query('delete from notifications where type = $1 and source_entity_id = $2', [input.type, input.sourceEntityId]);
  });
}

export async function readGeneratedCodeReplayState(input: {
  codeId: string;
  tenantId: string;
  organizationId: string;
}) {
  return withClient(async (client) => {
    const scope = [input.codeId, input.tenantId, input.organizationId];
    const code = await client.query<{ id: string; used: number; generated: number }>(
      'select id, used, generated from promotion_codes where id = $1 and tenant_id = $2 and organization_id = $3',
      scope,
    );
    const vouchers = await client.query<{ id: string; code: string; active: boolean }>(
      'select id, code, active from promotion_generated_codes where code_id = $1 and tenant_id = $2 and organization_id = $3 order by id',
      scope,
    );
    const usages = await client.query<{
      id: string;
      code_id: string;
      generated_code_id: string | null;
      tenant_id: string;
      organization_id: string;
      cart_id: string | null;
      order_id: string | null;
      reverted_at: string | null;
    }>(
      `select id, code_id, generated_code_id, tenant_id, organization_id, cart_id, order_id, reverted_at
         from promotion_code_usages
        where code_id = $1 and tenant_id = $2 and organization_id = $3 order by id`,
      scope,
    );
    return { code: code.rows[0] ?? null, vouchers: vouchers.rows, usages: usages.rows };
  });
}
