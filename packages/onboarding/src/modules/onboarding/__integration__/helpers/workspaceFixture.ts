import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures';
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes';

export async function purgeOnboardingFixture(email: string, knownTenantId: string | null): Promise<void> {
  await withClient(async (client) => {
    const requests = await client.query<{ tenant_id: string | null }>(
      'select tenant_id from onboarding_requests where email_hash = any($1::text[])',
      [lookupHashCandidates(email)],
    );
    const users = await client.query<{ tenant_id: string | null }>(
      'select tenant_id from users where email_hash = any($1::text[]) or lower(email) = $2',
      [lookupHashCandidates(email), email.toLowerCase()],
    );
    const tenantIds = new Set<string>();
    if (knownTenantId) tenantIds.add(knownTenantId);
    for (const row of [...requests.rows, ...users.rows]) if (row.tenant_id) tenantIds.add(row.tenant_id);
    for (const tenantId of tenantIds) await purgeTenantWhenSettled(client, tenantId);
    await client.query('delete from onboarding_requests where email_hash = any($1::text[])', [lookupHashCandidates(email)]);
  });
}

async function purgeTenantWhenSettled(client: IntegrationDbClient, tenantId: string): Promise<void> {
  const deadline = Date.now() + BACKGROUND_SETTLE_DEADLINE_MS;
  while (true) {
    await waitForTenantBackgroundWork(client, tenantId, deadline);
    await purgeTenantWorkspace(client, tenantId);
    await new Promise((resolve) => setTimeout(resolve, BACKGROUND_QUIET_MS));
    const leftovers = await countTenantRows(client, tenantId);
    if (leftovers === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`[internal] background work kept writing ${leftovers} rows for purged tenant ${tenantId}`);
    }
  }
}

const BACKGROUND_SETTLE_DEADLINE_MS = 240_000;
const BACKGROUND_QUIET_MS = 10_000;

const BACKGROUND_ACTIVITY_SOURCES = [
  { table: 'entity_index_jobs', activity: 'greatest(started_at, heartbeat_at, finished_at)', busy: 'finished_at is null' },
  { table: 'progress_jobs', activity: 'updated_at', busy: 'finished_at is null' },
  { table: 'entity_index_coverage', activity: 'refreshed_at', busy: null },
  { table: 'indexer_status_logs', activity: 'occurred_at', busy: null },
  { table: 'entity_indexes', activity: 'updated_at', busy: null },
  { table: 'search_tokens', activity: 'created_at', busy: null },
];

async function waitForTenantBackgroundWork(client: IntegrationDbClient, tenantId: string, deadline: number): Promise<void> {
  const existing = await client.query<{ table_name: string }>(
    'select table_name from information_schema.tables where table_schema = current_schema() and table_name = any($1::text[])',
    [BACKGROUND_ACTIVITY_SOURCES.map((source) => source.table)],
  );
  const present = new Set(existing.rows.map((row) => row.table_name));
  const sources = BACKGROUND_ACTIVITY_SOURCES.filter((source) => present.has(source.table));
  if (sources.length === 0) return;
  const busySql = sources
    .filter((source) => source.busy)
    .map((source) => `exists (select 1 from "${source.table}" where tenant_id = $1 and ${source.busy})`)
    .join(' or ') || 'false';
  const activitySql = sources
    .map((source) => `(select max(${source.activity}) from "${source.table}" where tenant_id = $1)`)
    .join(', ');
  while (Date.now() < deadline) {
    const result = await client.query<{ busy: boolean; last_activity: Date | null }>(
      `select ${busySql} as busy, greatest(${activitySql}) as last_activity`,
      [tenantId],
    );
    const { busy, last_activity: lastActivity } = result.rows[0];
    const quiet = !lastActivity || Date.now() - new Date(lastActivity).getTime() >= BACKGROUND_QUIET_MS;
    if (!busy && quiet) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function listTenantTables(client: IntegrationDbClient): Promise<string[]> {
  const result = await client.query<{ table_name: string }>(
    `select table_name from information_schema.columns
      where table_schema = current_schema() and column_name = 'tenant_id'
        and table_name in (select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE')`,
  );
  return result.rows.map((row) => row.table_name);
}

async function countTenantRows(client: IntegrationDbClient, tenantId: string): Promise<number> {
  let total = 0;
  for (const table of await listTenantTables(client)) {
    const result = await client.query<{ count: number }>(`select count(*)::int as count from "${table}" where tenant_id = $1`, [tenantId]);
    total += result.rows[0].count;
  }
  const tenant = await client.query<{ count: number }>('select count(*)::int as count from tenants where id = $1', [tenantId]);
  return total + tenant.rows[0].count;
}

async function purgeTenantWorkspace(client: IntegrationDbClient, tenantId: string): Promise<void> {
  const untenantedChildren = await client.query<{ child: string; child_column: string; parent: string; parent_column: string }>(
    `select child.relname as child, child_col.attname as child_column, parent.relname as parent, parent_col.attname as parent_column
       from pg_constraint fk
       join pg_class child on child.oid = fk.conrelid
       join pg_class parent on parent.oid = fk.confrelid
       join pg_attribute child_col on child_col.attrelid = fk.conrelid and child_col.attnum = fk.conkey[1]
       join pg_attribute parent_col on parent_col.attrelid = fk.confrelid and parent_col.attnum = fk.confkey[1]
      where fk.contype = 'f'
        and array_length(fk.conkey, 1) = 1
        and fk.connamespace = current_schema()::regnamespace
        and not exists (select 1 from pg_attribute a where a.attrelid = fk.conrelid and a.attname = 'tenant_id' and not a.attisdropped)
        and exists (select 1 from pg_attribute a where a.attrelid = fk.confrelid and a.attname = 'tenant_id' and not a.attisdropped)`,
  );
  for (const link of untenantedChildren.rows) {
    await client.query(
      `delete from "${link.child}" where "${link.child_column}" in (select "${link.parent_column}" from "${link.parent}" where tenant_id = $1)`,
      [tenantId],
    );
  }
  let pending = await listTenantTables(client);
  for (let pass = 0; pending.length > 0 && pass < 20; pass += 1) {
    const blocked: string[] = [];
    for (const table of pending) {
      try {
        await client.query(`delete from "${table}" where tenant_id = $1`, [tenantId]);
      } catch (error) {
        if ((error as { code?: string }).code !== '23503') throw error;
        blocked.push(table);
      }
    }
    pending = blocked;
  }
  if (pending.length > 0) throw new Error(`[internal] could not purge tenant ${tenantId} from: ${pending.join(', ')}`);
  await client.query('delete from tenants where id = $1', [tenantId]);
}
