import { Migration } from '@mikro-orm/migrations';

// Reads of one organization's orders newest first had no index to walk.
// sales_orders carried (organization_id, tenant_id) and its status / payment /
// fulfillment variants, none with a date column, so a page of
//
//   ... where organization_id = $1 and tenant_id = $2 and deleted_at is null
//   order by placed_at desc, id asc limit 100
//
// (the reports `sales.orders` flat list, whose default sort is placed_at desc
// with id as the keyset tiebreaker; keyset pages add placed_at / id range
// predicates) sorted the whole organization. Measured with 1M orders in the
// organization and 10M in the table: a parallel sequential scan reading 514,671
// buffers plus a top-N heapsort, 650-900 ms per page against a 300 ms budget.
//
// The index matches that order exactly: placed_at desc (nulls first, as
// ORDER BY placed_at DESC sorts them) then id asc, behind the equality scope
// columns, and partial on deleted_at is null like every list read. A page is
// then an index range scan of 100 entries. Ascending reads walk it backwards.
//
// Built CONCURRENTLY: sales_orders takes writes on every order change and is
// large on any install that has been running a while. CREATE INDEX
// CONCURRENTLY cannot run inside a transaction, hence isTransactional() =>
// false; the runner applies migrations one by one, so the opt-out is safe.
// Drop first so retrying a failed concurrent build removes PostgreSQL's
// INVALID index stub instead of letting IF NOT EXISTS report success over a
// table that stays unindexed. Same shape as Migration20260916120000.
export class Migration20261207120000_sales_orders_org_placed_idx extends Migration {

  override isTransactional(): boolean {
    return false;
  }

  override up(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "sales_orders_org_placed_idx";`);
    this.addSql(`create index concurrently "sales_orders_org_placed_idx" on "sales_orders" ("organization_id", "tenant_id", "placed_at" desc, "id") where deleted_at is null;`);
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index concurrently if exists "sales_orders_org_placed_idx";`);
  }

}
