import type { EntityManager } from '@mikro-orm/postgresql'
import { randomUUID } from 'node:crypto'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerSettings } from '../data/entities'
import {
  parseFreeMailDomainOverrides,
  type FreeMailDomainLists,
  type FreeMailDomainOverrides,
} from './freeMailDomains'

export type FreeMailDomainSettingsScope = {
  tenantId: string
  organizationId: string
}

export type WriteFreeMailDomainOverridesInput = FreeMailDomainSettingsScope & {
  overrides: FreeMailDomainLists
  /**
   * Runs after the settings row is locked with `SELECT … FOR UPDATE`, with the locked override's
   * `updatedAt` (`null` when no override is stored). Throwing aborts the write and the transaction.
   */
  assertVersion?: (currentUpdatedAt: string | null) => Promise<void>
}

export type WriteFreeMailDomainOverridesResult = {
  before: FreeMailDomainOverrides | null
  stored: FreeMailDomainOverrides
}

type LockedSettingsRow = { free_mail_domain_overrides: unknown }

export async function readFreeMailDomainOverrides(
  em: EntityManager,
  scope: FreeMailDomainSettingsScope,
): Promise<FreeMailDomainOverrides | null> {
  const settings = await findOneWithDecryption(
    em,
    CustomerSettings,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
  return parseFreeMailDomainOverrides(settings?.freeMailDomainOverrides ?? null)
}

export async function writeFreeMailDomainOverrides(
  em: EntityManager,
  input: WriteFreeMailDomainOverridesInput,
): Promise<WriteFreeMailDomainOverridesResult> {
  return em.transactional(async (trx) => {
    await trx.execute(
      `insert into customer_settings (id, organization_id, tenant_id, created_at, updated_at)
       values (?, ?, ?, now(), now())
       on conflict (organization_id, tenant_id) do nothing`,
      [randomUUID(), input.organizationId, input.tenantId],
    )
    const [locked] = await trx.execute<LockedSettingsRow[]>(
      `select free_mail_domain_overrides
       from customer_settings
       where organization_id = ? and tenant_id = ?
       for update`,
      [input.organizationId, input.tenantId],
    )
    const before = parseFreeMailDomainOverrides(locked?.free_mail_domain_overrides ?? null)
    if (input.assertVersion) await input.assertVersion(before?.updatedAt ?? null)
    const stored: FreeMailDomainOverrides = {
      additional: [...input.overrides.additional],
      excluded: [...input.overrides.excluded],
      updatedAt: new Date().toISOString(),
    }
    await trx.execute(
      `update customer_settings
       set free_mail_domain_overrides = ?::jsonb, updated_at = now()
       where organization_id = ? and tenant_id = ?`,
      [JSON.stringify(stored), input.organizationId, input.tenantId],
    )
    return { before, stored }
  })
}
