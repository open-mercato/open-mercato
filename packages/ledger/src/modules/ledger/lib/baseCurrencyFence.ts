// Ledger side of the base-currency fence (spec
// .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1 reporting
// pilot" → "Currency and pagination": once the scope has ledger postings,
// refuse a base change; a refused change invalidates outstanding report
// tokens; figures are withheld while the fence is lost).
//
// Direction of dependencies: the ledger depends on currencies, never the
// other way round. The currencies module owns the extension point
// (currencies/lib/baseCurrencyFence.ts); the ledger registers a guard there
// (di.ts) and takes the shared base lock while posting.
//
// - `ledgerPostingsBaseCurrencyGuard` runs inside every currency write that
//   changes the live base, under the exclusive base lock. With postings (or an
//   attested base) in the scope it refuses with 409 `base_currency_locked`,
//   after bumping the scope's report revision in its own committed
//   transaction so outstanding report tokens are invalid before the refusal
//   is acknowledged.
// - `enforcePostingBaseCurrency` runs in every posting transaction after the
//   shared base lock: the first posting of a scope records the base it used;
//   later postings must use the same base (422 `base_currency_changed`).
// - `resolveReportBaseCurrency` gives the reports the fenced base, or null
//   when figures must be withheld (`accounting_policy_unavailable`).

import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  lockBaseCurrencyScope,
  lockBaseCurrencyScopeShared,
  readLiveBaseCurrencyIds,
  type BaseCurrencyChangeGuard,
} from '@open-mercato/core/modules/currencies/lib/baseCurrencyFence'
import type { BalanceScope } from './accountBalances'
import { bumpReportRevision } from './scopeState'

export const LEDGER_BASE_CURRENCY_GUARD_ID = 'ledger.postings'

type FenceRow = { fenced: string | null; posted: boolean }

async function readFence(em: EntityManager, scope: BalanceScope): Promise<{ fenced: string | null; posted: boolean }> {
  const rows = await em.execute<FenceRow[]>(
    `select s.posting_base_currency_id::text as fenced,
            exists(select 1 from journal_entries je where je.tenant_id = ? and je.organization_id = ?) as posted
       from (select 1) as one
       left join ledger_scope_states s on s.tenant_id = ? and s.organization_id = ?`,
    [scope.tenantId, scope.organizationId, scope.tenantId, scope.organizationId],
  )
  return { fenced: rows[0]?.fenced ?? null, posted: Boolean(rows[0]?.posted) }
}

async function checkBaseChange(em: EntityManager, scope: BalanceScope) {
  const { fenced, posted } = await readFence(em, scope)
  if (!fenced && !posted) return null
  await bumpReportRevision(em, scope)
  return {
    status: 409,
    code: 'base_currency_locked',
    messageKey: 'ledger.errors.baseCurrencyLocked',
    messageFallback:
      'The base currency cannot be changed because this organization already has posted journal entries in it.',
  }
}

export const ledgerPostingsBaseCurrencyGuard: BaseCurrencyChangeGuard = {
  id: LEDGER_BASE_CURRENCY_GUARD_ID,
  check(em, { tenantId, organizationId }) {
    return checkBaseChange(em, { tenantId, organizationId })
  },
  async checkReference(em, { tenantId, organizationId, id, isBase }) {
    if (isBase) return checkBaseChange(em, { tenantId, organizationId })
    const params = [tenantId, organizationId, id]
    const [row] = await em.execute<Array<{ referenced: boolean }>>(
      `select exists(select 1 from journal_entries where tenant_id = ? and organization_id = ? and currency_id = ?)
           or exists(select 1 from journal_entry_lines where tenant_id = ? and organization_id = ? and currency_id = ?)
           or exists(select 1 from ledger_scope_states where tenant_id = ? and organization_id = ? and posting_base_currency_id = ?)
           as referenced`,
      [...params, ...params, ...params],
    )
    if (!row.referenced) return null
    return {
      status: 409,
      code: 'currency_in_use',
      messageKey: 'ledger.errors.currencyInUse',
      messageFallback: 'A currency used in journal entries cannot be deleted or have its code or precision changed.',
    }
  },
}

/**
 * Call at the start of a posting transaction, before the base currency is
 * read: holds the shared base lock to commit, so no base change can commit in
 * between.
 */
export async function lockPostingBaseCurrency(em: EntityManager, scope: BalanceScope): Promise<void> {
  await lockBaseCurrencyScopeShared(em, scope)
}

/**
 * Records the base currency of the scope's first posting, or checks that a
 * later posting uses the recorded one. History that predates the fence (prior
 * postings, nothing recorded) is left unattested: the reports withhold figures
 * until an operator attests it.
 */
export async function enforcePostingBaseCurrency(
  em: EntityManager,
  scope: BalanceScope,
  baseCurrencyId: string,
  translate: TranslateWithFallbackFn,
): Promise<void> {
  const { fenced, posted } = await readFence(em, scope)
  if (fenced) {
    if (fenced !== baseCurrencyId) {
      throw new CrudHttpError(422, {
        error: translate(
          'ledger.errors.baseCurrencyChanged',
          'The base currency of this organization differs from the one its postings use. Posting is blocked until the difference is resolved.',
        ),
        code: 'base_currency_changed',
      })
    }
    return
  }
  if (posted) return
  await em.execute(
    `insert into ledger_scope_states
            (tenant_id, organization_id, posting_base_currency_id, base_currency_attested_at, created_at, updated_at)
          values (?, ?, ?, now(), now(), now())
     on conflict (tenant_id, organization_id) do update set
       posting_base_currency_id = coalesce(ledger_scope_states.posting_base_currency_id, excluded.posting_base_currency_id),
       base_currency_attested_at = coalesce(ledger_scope_states.base_currency_attested_at, excluded.base_currency_attested_at),
       updated_at = now()`,
    [scope.tenantId, scope.organizationId, baseCurrencyId],
  )
}

/**
 * The base currency the reports may present figures in, read in the report
 * snapshot: exactly one live base, and — once the scope has postings — equal
 * to the fenced base. Null means withhold figures (no single base, history not
 * attested, or the fence was lost through a writer that bypassed it).
 */
export async function resolveReportBaseCurrency(em: EntityManager, scope: BalanceScope): Promise<string | null> {
  const live = await readLiveBaseCurrencyIds(em, scope)
  if (live.length !== 1) return null
  const { fenced, posted } = await readFence(em, scope)
  if (!posted) return live[0]
  return fenced === live[0] ? live[0] : null
}

export type AttestResult =
  | { ok: true; baseCurrencyId: string; alreadyAttested: boolean }
  | { ok: false; reason: 'no_single_base' | 'attested_to_other_base'; liveBaseCurrencyIds: string[]; fencedBaseCurrencyId: string | null }

/**
 * Operator attestation for history that predates the fence: records the
 * scope's current single base as the fenced base. Runs under the exclusive
 * base lock. Refuses when there is no single live base or when another base is
 * already fenced. Bumps the report revision.
 */
export async function attestBaseCurrency(em: EntityManager, scope: BalanceScope): Promise<AttestResult> {
  const result = await em.fork().transactional(async (tem): Promise<AttestResult> => {
    const txEm = tem as EntityManager
    await lockBaseCurrencyScope(txEm, scope)
    const live = await readLiveBaseCurrencyIds(txEm, scope)
    const { fenced } = await readFence(txEm, scope)
    if (live.length !== 1) return { ok: false, reason: 'no_single_base', liveBaseCurrencyIds: live, fencedBaseCurrencyId: fenced }
    if (fenced && fenced !== live[0]) {
      return { ok: false, reason: 'attested_to_other_base', liveBaseCurrencyIds: live, fencedBaseCurrencyId: fenced }
    }
    await txEm.execute(
      `insert into ledger_scope_states
              (tenant_id, organization_id, posting_base_currency_id, base_currency_attested_at, created_at, updated_at)
            values (?, ?, ?, now(), now(), now())
       on conflict (tenant_id, organization_id) do update set
         posting_base_currency_id = excluded.posting_base_currency_id,
         base_currency_attested_at = coalesce(ledger_scope_states.base_currency_attested_at, now()),
         updated_at = now()`,
      [scope.tenantId, scope.organizationId, live[0]],
    )
    return { ok: true, baseCurrencyId: live[0], alreadyAttested: fenced === live[0] }
  })
  if (result.ok) await bumpReportRevision(em, scope)
  return result
}
