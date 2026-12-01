import type { EntityManager } from '@mikro-orm/postgresql'
import { LedgerAccount } from '@open-mercato/core/modules/ledger/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

export type AccountScope = { tenantId: string; organizationId: string }

export type Translate = (key: string, fallback: string, params?: Record<string, string | number>) => string

/**
 * Rejects with 422 `ACCOUNT_OUT_OF_SCOPE` unless every supplied id is a live
 * (not soft-deleted) `LedgerAccount` of the given tenant and organization.
 * Null and undefined entries are skipped, duplicates are checked once.
 */
export async function assertAccountsInScope(
  em: EntityManager,
  scope: AccountScope,
  accountIds: ReadonlyArray<string | null | undefined>,
  translate: Translate,
): Promise<void> {
  const unique = Array.from(new Set(accountIds.filter((id): id is string => typeof id === 'string' && id.length > 0)))
  if (unique.length === 0) return
  const found = await findWithDecryption(
    em,
    LedgerAccount,
    { id: { $in: unique }, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null },
    { fields: ['id'] },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  const foundIds = new Set(found.map((account) => account.id))
  if (unique.some((id) => !foundIds.has(id))) {
    throw new CrudHttpError(422, {
      error: translate(
        'sales_invoices_gl_posting.errors.accountOutOfScope',
        'Each account must be an active ledger account of the selected organization.',
      ),
      code: 'ACCOUNT_OUT_OF_SCOPE',
    })
  }
}
