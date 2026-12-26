import { Migration } from '@mikro-orm/migrations'

export const SALES_ORDERS_CHANNEL_SCOPE_INDEX = 'sales_orders_channel_scope_idx'
export const SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX = 'sales_orders_order_number_trgm_idx'

// Ensures the pg_trgm extension exists before building the trigram GIN index.
// Matches catalog/Migration20260914120000: skips CREATE EXTENSION when already
// installed (so unprivileged app roles succeed when an operator or catalog
// pre-installed it) and turns privilege/allowlist rejections into an actionable
// message instead of aborting db:migrate with a bare permission error.
const ensurePgTrgmExtensionSql = `
  do $$
  begin
    if not exists (select 1 from pg_extension where extname = 'pg_trgm') then
      begin
        execute 'create extension if not exists "pg_trgm" schema public';
      exception when insufficient_privilege or feature_not_supported then
        raise exception using
          errcode = 'insufficient_privilege',
          message = 'Open Mercato requires the PostgreSQL "pg_trgm" extension for sales order number search, and this role may not create it.',
          hint = 'Connect as a superuser (or allowlist the extension on managed PostgreSQL) and run: CREATE EXTENSION IF NOT EXISTS "pg_trgm" SCHEMA public; then re-run yarn db:migrate.';
      end;
    end if;
  end
  $$;
`

// #14070. Sales order list/count queries filter by (organization_id, tenant_id,
// channel_id) with deleted_at IS NULL, and search by leading-wildcard
// `order_number ILIKE '%...%'`. Without these indexes, both queries scan the
// entire tenant/org partition via sales_orders_org_tenant_idx (the unique btree
// on order_number cannot satisfy leading-wildcard ILIKE).
//
// Built CONCURRENTLY to avoid write-locking sales_orders during index creation,
// so isTransactional() => false, and dropped first so a retried build replaces
// any INVALID stub left by an interrupted run.
export class Migration20261223000000_sales_orders_channel_and_order_number_idx extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override up(): void | Promise<void> {
    this.addSql(ensurePgTrgmExtensionSql)
    this.addSql(`drop index concurrently if exists "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}";`)
    this.addSql(
      `create index concurrently "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}" on "sales_orders" ("organization_id", "tenant_id", "channel_id") where "channel_id" is not null and "deleted_at" is null;`,
    )
    this.addSql(`drop index concurrently if exists "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}";`)
    this.addSql(
      `create index concurrently "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}" on "sales_orders" using gin ("order_number" gin_trgm_ops) where "deleted_at" is null;`,
    )
  }

  override down(): void | Promise<void> {
    // pg_trgm is deliberately left in place: other modules (e.g. catalog) may
    // depend on it, and dropping an extension cascades to objects we do not own.
    this.addSql(`drop index concurrently if exists "${SALES_ORDERS_ORDER_NUMBER_TRGM_INDEX}";`)
    this.addSql(`drop index concurrently if exists "${SALES_ORDERS_CHANNEL_SCOPE_INDEX}";`)
  }
}
