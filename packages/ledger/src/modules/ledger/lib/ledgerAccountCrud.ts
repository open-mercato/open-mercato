import type { CrudEventsConfig, CrudIndexerConfig } from '@open-mercato/shared/lib/crud/types'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { E } from '#generated/entities.ids.generated'
import type { LedgerAccount, LedgerAccountType } from '../data/entities'

// Plain strings, matching this module's own `encryption.ts` entityId
// convention (`'<module>:<table_name>'`).
export const LEDGER_ACCOUNT_ENTITY_ID = 'ledger:ledger_account'
export const LEDGER_ACCOUNT_TYPE_ENTITY_ID = 'ledger:ledger_account_type'

type AccountDeletionGuard = (
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  ids: string[],
) => Promise<void>

export async function checkAccountDeletion(
  container: SoftResolver,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  ids: string[],
): Promise<void> {
  const guard = tryResolve<AccountDeletionGuard>(container, 'ledgerAccountDeletionGuard')
  if (guard && ids.length) await guard(em, scope, ids)
}

// Event and indexer configuration shared by every command that creates,
// updates or deletes a `LedgerAccount` / `LedgerAccountType` row: the
// single-row commands (`ledgerAccounts.ts`, `ledgerAccountTypes.ts` — which
// also renumbers dependent accounts and has to announce those updates) and
// the bulk `importDefaultChartOfAccounts`, so imported rows reach search and
// subscribers exactly like rows created one at a time.
export const ledgerAccountCrudEvents: CrudEventsConfig<LedgerAccount> = {
  module: 'ledger',
  entity: 'ledger_account',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const ledgerAccountCrudIndexer: CrudIndexerConfig<LedgerAccount> = {
  entityType: E.ledger.ledger_account,
}

export const ledgerAccountTypeCrudEvents: CrudEventsConfig<LedgerAccountType> = {
  module: 'ledger',
  entity: 'ledger_account_type',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export const ledgerAccountTypeCrudIndexer: CrudIndexerConfig<LedgerAccountType> = {
  entityType: E.ledger.ledger_account_type,
}
