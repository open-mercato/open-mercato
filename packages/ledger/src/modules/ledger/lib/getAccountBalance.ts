// `getAccountBalance` — one account's base-currency balance as of an
// accounting date, for `GET /api/ledger/accounts/:id/balance`.
//
// Spec: .ai/specs/2026-09-09-general-ledger-account-balances.md, "Phase 1
// reporting pilot" and API Contracts → `GET /api/ledger/accounts/:id/balance`.
// Phase 1 is flat: the account's own posted lines only (no parent rollup), and
// `currency`/`balanceInAccountCurrency` are always null.
//
// Every read happens in one REPEATABLE READ, read-only snapshot (see
// `runInReportSnapshot`): the account, its type, the base currency, the
// trusted day and the sums cannot disagree with each other.

import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { MoneyInput } from '@open-mercato/shared/lib/money'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { LedgerAccount, LedgerAccountType } from '../data/entities'
import {
  EMPTY_TURNOVER,
  asOfWindow,
  computeAccountFigures,
  loadAccountTurnovers,
  readSnapshotUtcDay,
  resolveReportCurrency,
  serializeReportMoney,
  runInReportSnapshot,
  type BalanceScope,
} from './accountBalances'
import { readScopeState } from './scopeState'
import { resolveReportBaseCurrency } from './baseCurrencyFence'

export type AccountBalanceDto = {
  accountId: string
  asOf: string
  balance: MoneyInput
  currencyId: string
  currency: null
  balanceInAccountCurrency: null
}

/**
 * Failure codes, in the order the spec checks them for an existing account:
 * a missing or foreign account first (so foreign existence never leaks), then
 * the future date, then the base-currency coverage.
 */
export type AccountBalanceFailure =
  | 'reporting_not_activated'
  | 'account_not_found'
  | 'report_future_date_unsupported'
  | 'accounting_policy_unavailable'
  | 'report_hierarchy_invalid'

export type AccountBalanceResult =
  | { ok: true; value: AccountBalanceDto }
  | { ok: false; error: AccountBalanceFailure }

export async function getAccountBalance(
  container: AppContainer,
  input: BalanceScope & { accountId: string; asOf?: string },
): Promise<AccountBalanceResult> {
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  return runInReportSnapshot(container.resolve<EntityManager>('em'), async (tem) => {
    const state = await readScopeState(tem, scope)
    if (!state.idempotencyKeyRequired) return { ok: false, error: 'reporting_not_activated' }

    const account = await findOneWithDecryption(
      tem,
      LedgerAccount,
      { id: input.accountId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    if (!account) return { ok: false, error: 'account_not_found' }

    const today = await readSnapshotUtcDay(tem)
    const asOf = input.asOf ?? today
    if (asOf > today) return { ok: false, error: 'report_future_date_unsupported' }

    const accountType = await findOneWithDecryption(
      tem,
      LedgerAccountType,
      { id: account.accountTypeId, ...scope, deletedAt: null },
      undefined,
      scope,
    )
    if (!accountType) return { ok: false, error: 'report_hierarchy_invalid' }

    // Base-currency fence (lib/baseCurrencyFence.ts): one live base, equal to the
    // base the scope's postings are fenced to; otherwise withhold figures.
    const baseCurrencyId = await resolveReportBaseCurrency(tem, scope)
    const currency = baseCurrencyId && await resolveReportCurrency(container, tem, scope, baseCurrencyId)
    if (!currency || !baseCurrencyId) return { ok: false, error: 'accounting_policy_unavailable' }

    const turnovers = await loadAccountTurnovers(tem, scope, asOfWindow(asOf), { accountId: account.id })
    const figures = computeAccountFigures(turnovers.get(account.id) ?? EMPTY_TURNOVER, accountType.normalBalance, currency)

    return {
      ok: true,
      value: {
        accountId: account.id,
        asOf,
        balance: serializeReportMoney(figures.closingBalance),
        currencyId: baseCurrencyId,
        currency: null,
        balanceInAccountCurrency: null,
      },
    }
  })
}
