// Durable per-scope state of the account-create idempotency migration and the
// reporting pilot (`ledger_scope_states`, see data/entities.ts → LedgerScopeState).
//
// Reads run on the caller's EntityManager so a report reads the state inside
// its own snapshot. Writes are operator actions (cli.ts) and run in their own
// transaction through `em.execute`; every counter only increases.

import type { EntityManager } from '@mikro-orm/postgresql'
import type { BalanceScope } from './accountBalances'

export type ScopeState = {
  idempotencyEpoch: string
  reportRevision: string
  idempotencyKeyRequired: boolean
  postingBaseCurrencyId: string | null
}

export const DEFAULT_SCOPE_STATE: ScopeState = Object.freeze({
  idempotencyEpoch: '1',
  reportRevision: '0',
  idempotencyKeyRequired: false,
  postingBaseCurrencyId: null,
})

type StateRow = {
  idempotency_epoch: string
  report_revision: string
  idempotency_key_required: boolean
  posting_base_currency_id?: string | null
}

const toState = (row: StateRow | undefined): ScopeState =>
  row
    ? {
        idempotencyEpoch: String(row.idempotency_epoch),
        reportRevision: String(row.report_revision),
        idempotencyKeyRequired: Boolean(row.idempotency_key_required),
        postingBaseCurrencyId: row.posting_base_currency_id ?? null,
      }
    : DEFAULT_SCOPE_STATE

export async function readScopeState(em: EntityManager, scope: BalanceScope): Promise<ScopeState> {
  const rows = await em.execute<StateRow[]>(
    `select idempotency_epoch::text as idempotency_epoch, report_revision::text as report_revision, idempotency_key_required,
            posting_base_currency_id::text as posting_base_currency_id
       from ledger_scope_states
      where tenant_id = ? and organization_id = ?`,
    [scope.tenantId, scope.organizationId],
  )
  return toState(rows[0])
}

async function upsertScopeState(
  em: EntityManager,
  scope: BalanceScope,
  insert: { epoch: string; revision: string; required: boolean },
  setClause: string,
  params: unknown[] = [],
): Promise<ScopeState> {
  return em.fork().transactional(async (tem) => {
    const rows = await tem.execute<StateRow[]>(
      `insert into ledger_scope_states
              (tenant_id, organization_id, idempotency_epoch, report_revision, idempotency_key_required, key_required_since, created_at, updated_at)
            values (?, ?, ?::bigint, ?::bigint, ?, case when ? then now() else null end, now(), now())
       on conflict (tenant_id, organization_id) do update set ${setClause}, updated_at = now()
       returning idempotency_epoch::text as idempotency_epoch, report_revision::text as report_revision, idempotency_key_required,
                 posting_base_currency_id::text as posting_base_currency_id`,
      [scope.tenantId, scope.organizationId, insert.epoch, insert.revision, insert.required, insert.required, ...params],
    )
    return toState(rows[0])
  })
}

/**
 * Turns the per-scope cutover flag `ledger.accounts.create.idempotency_key_required`
 * on or off. On: account-create callers must send `Idempotency-Key` and both
 * reports are enabled in the scope. Off: keyless creates are accepted again and
 * the reports are disabled. Every change also bumps the report revision.
 */
export async function setIdempotencyKeyRequired(em: EntityManager, scope: BalanceScope, required: boolean): Promise<ScopeState> {
  return upsertScopeState(
    em,
    scope,
    { epoch: '1', revision: '1', required },
    `idempotency_key_required = ?,
     key_required_since = case when ? then coalesce(ledger_scope_states.key_required_since, now()) else null end,
     report_revision = ledger_scope_states.report_revision + 1`,
    [required, required],
  )
}

/**
 * Publishes a strictly greater idempotency epoch for the scope. Run it after
 * every restore or failover: keys and report tokens minted under the old epoch
 * are then refused (`idempotency_key_unverifiable`, `report_changed`).
 */
export async function bumpIdempotencyEpoch(em: EntityManager, scope: BalanceScope): Promise<ScopeState> {
  return upsertScopeState(em, scope, { epoch: '2', revision: '0', required: false }, 'idempotency_epoch = ledger_scope_states.idempotency_epoch + 1')
}

/**
 * Invalidates every outstanding report continuation token of the scope. For
 * writers whose change leaves no other durable trace the report fingerprint
 * can see (e.g. a refused base-currency change, PR 6 of the plan).
 */
export async function bumpReportRevision(em: EntityManager, scope: BalanceScope): Promise<ScopeState> {
  return upsertScopeState(em, scope, { epoch: '1', revision: '1', required: false }, 'report_revision = ledger_scope_states.report_revision + 1')
}
