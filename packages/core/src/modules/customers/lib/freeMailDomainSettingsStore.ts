import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { normalizeIsoToken } from '@open-mercato/shared/lib/crud/optimistic-lock'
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
  expectedUpdatedAt: string | null
}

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

function normalizeExpectedToken(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return normalizeIsoToken(trimmed)
}

export async function writeFreeMailDomainOverrides(
  em: EntityManager,
  input: WriteFreeMailDomainOverridesInput,
): Promise<FreeMailDomainOverrides> {
  const stored: FreeMailDomainOverrides = {
    additional: [...input.overrides.additional],
    excluded: [...input.overrides.excluded],
    updatedAt: new Date().toISOString(),
  }
  const expected = normalizeExpectedToken(input.expectedUpdatedAt)
  const versionPredicate = expected === null
    ? sql``
    : sql`where customer_settings.free_mail_domain_overrides->>'updatedAt' = ${expected}`
  const db = em.getKysely()
  const { rows } = await sql<{ id: string }>`
    insert into customer_settings (id, organization_id, tenant_id, free_mail_domain_overrides, created_at, updated_at)
    values (gen_random_uuid(), ${input.organizationId}, ${input.tenantId}, ${JSON.stringify(stored)}::jsonb, now(), now())
    on conflict (organization_id, tenant_id) do update
      set free_mail_domain_overrides = excluded.free_mail_domain_overrides, updated_at = now()
      ${versionPredicate}
    returning id`
    .execute(db)
  if (rows.length === 0 && expected !== null) {
    const current = await readFreeMailDomainOverrides(em.fork(), input)
    throw new CrudHttpError(409, buildOptimisticLockConflictBody(current?.updatedAt ?? expected, expected))
  }
  return stored
}
