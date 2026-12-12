export const ACCESS_SCOPE_QUERY_HOOK_DI_KEY = 'accessScopeQueryHook'
export const ACCESS_SCOPE_FIELD_HOOK_DI_KEY = 'accessScopeFieldHook'

export type PrincipalAccessSubject = {
  kind: 'principal'
  userId: string
  tenantId: string
  apiKeyId?: string | null
  requiredFeatures: string[]
  effectiveOrganizationId: string | null
}

export type SystemAccessSubject = {
  kind: 'system'
  tenantId: string | null
  reason: string
}

export type AccessSubject = PrincipalAccessSubject | SystemAccessSubject

export type RowAccessValue = string | number | boolean

/**
 * Engine-neutral row predicate. Column names refer to the table in scope: the governed
 * entity's base table at the top level, or the `exists` table inside its `where` terms.
 * An `exists` node correlates `table.joinColumn` with `parentColumn` (default `id`) of
 * the enclosing scope. Empty `and` matches every row; empty `or` and empty `in` match none.
 * `not` negates its term with SQL semantics: a comparison on a NULL column matches neither
 * the term nor its negation, so pair it with `isNull` when NULL rows must be admitted.
 * `{ op: 'not', term: { op: 'exists', ... } }` admits rows without a matching related row.
 */
export type RowAccessTerm =
  | { op: 'eq'; column: string; value: RowAccessValue }
  | { op: 'in'; column: string; values: RowAccessValue[] }
  | { op: 'isNull'; column: string; negate?: boolean }
  | { op: 'and'; terms: RowAccessTerm[] }
  | { op: 'or'; terms: RowAccessTerm[] }
  | { op: 'exists'; table: string; joinColumn: string; parentColumn?: string; where: RowAccessTerm[] }
  | { op: 'not'; term: RowAccessTerm }

/**
 * `terms` grants access to a row when ALL of its terms match, so adding a term can only narrow access. An empty list matches no row.
 * `fingerprint` must change whenever the terms change; it is appended to cache keys.
 */
export type RowAccessDecision =
  | { kind: 'unrestricted' }
  | { kind: 'deny'; reason: string }
  | { kind: 'terms'; terms: RowAccessTerm[]; fingerprint: string }

export type FieldUse = {
  filter: string[]
  sort: string[]
  group: string[]
  aggregate: string[]
  search: string[]
}

export interface AccessScopeQueryHook {
  governs(entityId: string): boolean
  decide(entityId: string, subject: AccessSubject): Promise<RowAccessDecision>
  excludedIndexFields?(entityId: string, tenantId: string): Promise<string[]>
}

/**
 * `projectRows` must be idempotent: callers may project the same rows more than once.
 * `maskValue` (optional, additive) returns the token `projectRows` writes for a masked field,
 * or `undefined` when the field has no mask. Writes drop a field whose posted value equals it.
 * `stripUnchangedFields` (optional, additive) is the asynchronous, tenant-aware counterpart: the
 * CRUD factory passes it the raw POST/PUT body (`recordId` is the body `id` on updates, `null` on
 * creates) before schema validation and `mapInput`, and writes the body it returns. A provider uses
 * it to drop mask tokens it can only recognise from stored values, so a masked field posted back
 * unchanged neither fails validation nor overwrites the stored value.
 * `governs` (optional, additive) reports the entities whose fields the hook restricts.
 * - When it is defined and returns false for an entity, the hook is skipped for that entity:
 *   `validateQuery`, `projectRows` and `maskValue` are not called, rows are returned unchanged and
 *   no access subject is required.
 * - When it is defined and returns true, every read needs an access subject (a subjectless read
 *   raises `AccessSubjectRequiredError`) and the hook validates and projects as usual.
 * - When it is omitted, the hook is applied to every entity: rows are projected and masks are
 *   checked for all entities, projection without a subject raises, and a subjectless engine query
 *   raises only when the registered `AccessScopeQueryHook.governs` reports the entity.
 */
export interface AccessScopeFieldHook {
  governs?(entityId: string): boolean
  validateQuery(entityId: string, subject: AccessSubject, use: FieldUse): Promise<void>
  projectRows<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, rows: T[]): Promise<T[]>
  maskValue?(entityId: string, field: string): unknown
  stripUnchangedFields?(
    entityId: string,
    subject: AccessSubject,
    recordId: string | null,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>>
}

/**
 * Whether `hook` restricts the fields of `entityId`. False only when the hook defines `governs`
 * and it returns false; callers then skip validation, projection and masking for the entity.
 */
export function fieldHookAppliesTo(hook: AccessScopeFieldHook, entityId: string): boolean {
  return typeof hook.governs !== 'function' || hook.governs(entityId) === true
}

export type FieldAccessLevel = 'editable' | 'read_only' | 'masked' | 'hidden'

export type RecordAccessMeta = {
  canEdit?: boolean
  fields?: Record<string, FieldAccessLevel>
}

export const RECORD_ACCESS_META_KEY = '_access'
