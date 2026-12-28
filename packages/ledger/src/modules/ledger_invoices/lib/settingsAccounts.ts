import type { EntityManager } from '@mikro-orm/postgresql'
import { LedgerAccount } from '@open-mercato/ledger/modules/ledger/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { escapeLikePattern } from '@open-mercato/shared/lib/db/escapeLikePattern'
import type { SettingsScope } from './moduleConfig'

export const SETTINGS_ACCOUNT_OPTIONS_LIMIT = 50

export type SettingsAccountOption = {
  id: string
  number: string
  description: string | null
}

/**
 * Lists the ledger accounts the settings can store: active (not deleted)
 * accounts of exactly the selected organization and tenant, the same rule the
 * save applies (`ACCOUNT_OUT_OF_SCOPE`), so the pickers never offer an account
 * of another organization in the caller's scope. `search` matches the account
 * number or description.
 */
export async function listSettingsAccountOptions(
  em: EntityManager,
  scope: SettingsScope,
  search?: string | null,
  id?: string | null,
): Promise<SettingsAccountOption[]> {
  const trimmed = search?.trim()
  const pattern = trimmed ? `%${escapeLikePattern(trimmed)}%` : null
  const trimmedId = id?.trim() || null
  const accounts = await findWithDecryption(
    em,
    LedgerAccount,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
      ...(trimmedId ? { id: trimmedId } : {}),
      ...(pattern ? { $or: [{ number: { $ilike: pattern } }, { description: { $ilike: pattern } }] } : {}),
    },
    { orderBy: { number: 'ASC' }, limit: SETTINGS_ACCOUNT_OPTIONS_LIMIT },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  return accounts.map((account) => ({
    id: String(account.id),
    number: String(account.number),
    description: account.description ?? null,
  }))
}
