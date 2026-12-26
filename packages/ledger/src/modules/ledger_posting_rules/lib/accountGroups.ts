import type { EntityManager } from '@mikro-orm/postgresql'
import { LedgerAccount, LedgerAccountGroup, LedgerAccountType } from '../../ledger/data/entities'

type Scope = { organizationId: string; tenantId: string }

export async function loadAccountTypeAndGroup(
  em: EntityManager,
  accountId: string,
  scope: Scope,
): Promise<{ accountType: LedgerAccountType | null; group: LedgerAccountGroup | null }> {
  const account = await em.findOne(LedgerAccount, {
    id: accountId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (!account) return { accountType: null, group: null }

  const accountType = await em.findOne(LedgerAccountType, {
    id: account.accountTypeId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  if (!accountType || !accountType.accountGroupId) return { accountType: accountType ?? null, group: null }

  const group = await em.findOne(LedgerAccountGroup, {
    id: accountType.accountGroupId,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
  return { accountType, group: group ?? null }
}

export async function isAccountInPolishGroup(
  em: EntityManager,
  accountId: string,
  scope: Scope,
  groupCode: string,
): Promise<boolean> {
  const { group } = await loadAccountTypeAndGroup(em, accountId, scope)
  return Boolean(group && group.jurisdiction === 'PL' && group.code === groupCode)
}
