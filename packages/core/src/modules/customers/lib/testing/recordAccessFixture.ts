import { sql, type Kysely } from 'kysely'
import type { ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { AccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import type {
  AccessScopeFieldHook,
  AccessScopeQueryHook,
  AccessSubject,
  RecordAccessMeta,
  RowAccessDecision,
} from '@open-mercato/shared/lib/access/types'

/**
 * Test-only record access provider for the integration suite
 * (`.ai/specs/2026-12-10-record-access-extension-seams.md` → Testing).
 *
 * Registered ONLY when `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE` is truthy; otherwise no hook,
 * no enricher and no extra query exists. Even when registered it governs only principals
 * holding a RAF-GOVERNED- (deals) or RAF-INTERACTIONS- (own or unassigned interactions) role, so the
 * seeded admin, employee and superadmin accounts keep their unrestricted access.
 *
 * Policy for governed principals on `customers:customer_deal`:
 * - rows: readable when `owner_user_id` is empty or equals the principal;
 * - field `value_amount` / `valueAmount`: masked in every read, rejected in filters, sorts and searches;
 * - `_access` on deal detail responses marks `valueAmount` as masked for the CrudForm.
 */
export const RECORD_ACCESS_FIXTURE_ENV = 'OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE'
export const RECORD_ACCESS_FIXTURE_ROLE_PREFIX = 'RAF-GOVERNED-'
export const RECORD_ACCESS_FIXTURE_ENTITY_ID = 'customers:customer_deal'
export const RECORD_ACCESS_FIXTURE_ENRICHER_ENTITY = 'customers.deal'
export const RECORD_ACCESS_FIXTURE_MASK = '••••'
export const RECORD_ACCESS_FIXTURE_MASKED_FIELDS: readonly string[] = ['value_amount', 'valueAmount']

const INTERACTION_ENTITY_ID = 'customers:customer_interaction'
const INTERACTION_ROLE_PREFIX = 'RAF-INTERACTIONS-'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type FixtureKyselyDb = Record<string, Record<string, unknown>>
type KyselyCapableEm = { getKysely?: () => Kysely<FixtureKyselyDb> }

export function isRecordAccessFixtureEnabled(): boolean {
  return parseBooleanWithDefault(process.env[RECORD_ACCESS_FIXTURE_ENV], false)
}

function readKysely(em: unknown): Kysely<FixtureKyselyDb> | null {
  if (!em || typeof em !== 'object') return null
  const candidate = em as KyselyCapableEm
  return typeof candidate.getKysely === 'function' ? candidate.getKysely() : null
}

export async function isRecordAccessFixturePrincipal(
  em: unknown,
  userId: string | null | undefined,
  tenantId: string | null | undefined,
): Promise<boolean> {
  return hasFixtureRole(em, userId, tenantId, RECORD_ACCESS_FIXTURE_ROLE_PREFIX)
}

async function hasFixtureRole(
  em: unknown,
  userId: string | null | undefined,
  tenantId: string | null | undefined,
  rolePrefix: string,
): Promise<boolean> {
  if (!userId || !tenantId || !UUID_PATTERN.test(userId) || !UUID_PATTERN.test(tenantId)) return false
  const kysely = readKysely(em)
  if (!kysely) return false
  const result = await sql<{ found: number }>`
    select 1 as found
    from user_roles as user_role
    join roles as role on role.id = user_role.role_id
    where user_role.user_id = ${userId}
      and user_role.deleted_at is null
      and role.deleted_at is null
      and role.tenant_id = ${tenantId}
      and role.name like ${`${rolePrefix}%`}
    limit 1
  `.execute(kysely)
  return result.rows.length > 0
}

function isGovernedSubject(em: unknown, subject: AccessSubject): Promise<boolean> {
  if (subject.kind !== 'principal') return Promise.resolve(false)
  return isRecordAccessFixturePrincipal(em, subject.userId, subject.tenantId)
}

function ownOrUnassignedDecision(userId: string, column: 'owner_user_id' | 'author_user_id'): RowAccessDecision {
  return {
    kind: 'terms',
    terms: [{
      op: 'or',
      terms: [
        { op: 'isNull', column },
        { op: 'eq', column, value: userId },
      ],
    }],
    fingerprint: column === 'owner_user_id'
      ? `customers-record-access-fixture:${userId}`
      : `customers-interactions-fixture:${userId}`,
  }
}

export type RecordAccessFixtureHooks = {
  queryHook: AccessScopeQueryHook
  fieldHook: AccessScopeFieldHook
}

export function createRecordAccessFixtureHooks(resolveEm: () => unknown): RecordAccessFixtureHooks {
  const queryHook: AccessScopeQueryHook = {
    governs(entityId) {
      return entityId === RECORD_ACCESS_FIXTURE_ENTITY_ID || entityId === INTERACTION_ENTITY_ID
    },
    async decide(entityId, subject) {
      if (subject.kind !== 'principal') return { kind: 'unrestricted' }
      if (entityId === INTERACTION_ENTITY_ID) {
        if (!(await hasFixtureRole(resolveEm(), subject.userId, subject.tenantId, INTERACTION_ROLE_PREFIX))) {
          return { kind: 'unrestricted' }
        }
        return ownOrUnassignedDecision(subject.userId, 'author_user_id')
      }
      if (entityId !== RECORD_ACCESS_FIXTURE_ENTITY_ID || !(await isGovernedSubject(resolveEm(), subject))) {
        return { kind: 'unrestricted' }
      }
      return ownOrUnassignedDecision(subject.userId, 'owner_user_id')
    },
    async excludedIndexFields() {
      return []
    },
  }

  const fieldHook: AccessScopeFieldHook = {
    async validateQuery(entityId, subject, use) {
      if (entityId !== RECORD_ACCESS_FIXTURE_ENTITY_ID) return
      const queried = [...use.filter, ...use.sort, ...use.group, ...use.aggregate, ...use.search]
      const denied = Array.from(new Set(queried.filter((field) => RECORD_ACCESS_FIXTURE_MASKED_FIELDS.includes(field))))
      if (denied.length === 0) return
      if (!(await isGovernedSubject(resolveEm(), subject))) return
      throw new AccessFieldQueryDeniedError(entityId, denied)
    },
    async projectRows(entityId, subject, rows) {
      if (entityId !== RECORD_ACCESS_FIXTURE_ENTITY_ID || rows.length === 0) return rows
      if (!(await isGovernedSubject(resolveEm(), subject))) return rows
      return rows.map((row) => {
        const projected: Record<string, unknown> = { ...row }
        for (const field of RECORD_ACCESS_FIXTURE_MASKED_FIELDS) {
          if (field in projected) projected[field] = RECORD_ACCESS_FIXTURE_MASK
        }
        return projected as typeof row
      })
    },
    maskValue(entityId, field) {
      return entityId === RECORD_ACCESS_FIXTURE_ENTITY_ID && RECORD_ACCESS_FIXTURE_MASKED_FIELDS.includes(field)
        ? RECORD_ACCESS_FIXTURE_MASK
        : undefined
    },
  }

  return { queryHook, fieldHook }
}

const FIXTURE_ACCESS_META: RecordAccessMeta = { canEdit: true, fields: { valueAmount: 'masked' } }

type FixtureDealRecord = Record<string, unknown>

export function createRecordAccessFixtureEnrichers(): ResponseEnricher<FixtureDealRecord>[] {
  if (!isRecordAccessFixtureEnabled()) return []
  const enricher: ResponseEnricher<FixtureDealRecord> = {
    id: 'customers.record-access-fixture',
    targetEntity: RECORD_ACCESS_FIXTURE_ENRICHER_ENTITY,
    detailOnly: true,
    priority: 0,
    timeout: 2000,
    critical: false,
    async enrichOne(record, context) {
      if (!(await isRecordAccessFixturePrincipal(context.em, context.userId, context.tenantId))) return record
      return { ...record, _access: FIXTURE_ACCESS_META }
    },
    async enrichMany(records, context) {
      if (records.length === 0) return records
      if (!(await isRecordAccessFixturePrincipal(context.em, context.userId, context.tenantId))) return records
      return records.map((record) => ({ ...record, _access: FIXTURE_ACCESS_META }))
    },
  }
  return [enricher]
}
