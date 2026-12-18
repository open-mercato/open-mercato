import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiCall, readScopedApiRequestHeaders, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import type { GuardedMutationRunner } from './hooks/useInteractionMutations'
import {
  CONTACT_POINT_RECONCILE_RESOURCE_KIND, CONTACT_POINT_RESOURCE_KIND, type ContactPointKind, type ContactPointReconciliationState,
} from '../../lib/contactPoints/constants'

export type { ContactPointKind } from '../../lib/contactPoints/constants'

type TypeEntry = { label: string; color: string | null; icon: string | null }
type Pagination = { total: number; page: number; pageSize: number }
type Reconciliation = Record<ContactPointKind, ContactPointReconciliationState>

export type ContactPointValues = { kind: ContactPointKind; type: string | null; value: string; isPrimary: boolean }
export type ContactPointItem = ContactPointValues & {
  id: string
  entityId: string
  typeEntry: TypeEntry | null
  normalizedValue: string | null
  normalizationState: 'valid' | 'legacy_unparsed'
  deliveryStatus: 'unknown' | 'deliverable' | 'bounced' | 'invalid'
  deliveryStatusAt: string | null
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}
export type ChangedPoint = ContactPointItem & { change: 'created' | 'updated' | 'deleted' }
export type PrimaryEntry = (ContactPointItem & { pending: false })
  | { id: null; kind: ContactPointKind; value: string; pending: true }
export type ContactPointList = Pagination & {
  items: ContactPointItem[]
  totalPages: number
  entityUpdatedAt: string
  primaries: Record<ContactPointKind, PrimaryEntry | null>
  reconciliation: Reconciliation
}
export type ReconcileResponse = {
  changedPoints: ChangedPoint[]
  entityUpdatedAt: string
  previousEntityUpdatedAt: string
  projection: Record<ContactPointKind, string | null>
  reconciliation: Reconciliation
}
type MutationResponse = { entityUpdatedAt: string; projectionChanged: ContactPointKind[]; changedPoints: ChangedPoint[] }
type SaveResponse = MutationResponse & { item: ContactPointItem }
type DeleteResponse = MutationResponse & { id: string; updatedAt: string; deletedAt: string }
type TypeOptionsResponse = Pagination & { items: Array<TypeEntry & { value: string; isDefault: boolean }> }

const endpoint = '/api/customers/contact-points'

async function request<T extends Record<string, unknown>>(
  path: string,
  init?: RequestInit,
  options?: { inheritScopedHeaders?: boolean },
): Promise<T> {
  const { ok, status, result } = await apiCall<T>(path, init, options)
  if (!ok) throw new CrudHttpError(status, result ?? undefined)
  if (result === null) throw new Error('[internal] Missing contact point response')
  return result
}

function jsonRequest(method: 'POST' | 'PUT', body: Record<string, unknown>, headers: Record<string, string> = {}): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }
}

export function listContactPoints({ entityId, page, id, kind, signal }: {
  entityId: string
  page?: number
  id?: string
  kind?: ContactPointKind
  signal?: AbortSignal
}) {
  const query = new URLSearchParams({ entityId })
  if (page !== undefined) query.set('page', String(page))
  if (id !== undefined) query.set('id', id)
  if (kind !== undefined) query.set('kind', kind)
  return request<ContactPointList>(`${endpoint}?${query}`, { signal })
}

export function listContactPointTypeOptions({ entityId, q, page, signal }: {
  entityId: string
  q?: string
  page?: number
  signal?: AbortSignal
}) {
  const query = new URLSearchParams({ entityId })
  if (q !== undefined) query.set('q', q)
  if (page !== undefined) query.set('page', String(page))
  return request<TypeOptionsResponse>(`${endpoint}/type-options?${query}`, { signal })
}

type ReconcileKinds = readonly [ContactPointKind] | readonly ['email', 'phone'] | readonly ['phone', 'email']

function scopedHeadersWithoutChildLock() {
  return Object.fromEntries(Object.entries(readScopedApiRequestHeaders())
    .filter(([name]) => name.toLowerCase() !== OPTIMISTIC_LOCK_HEADER_NAME))
}

export function reconcileContactPoints(entityId: string, kinds: ReconcileKinds) {
  return request<ReconcileResponse>(`${endpoint}/reconcile`,
    jsonRequest('POST', { entityId, kinds }, scopedHeadersWithoutChildLock()), { inheritScopedHeaders: false })
}

export function createContactPoint(entityId: string, entityUpdatedAt: string, values: ContactPointValues) {
  const { kind, type, value, isPrimary } = values
  return request<SaveResponse>(endpoint, jsonRequest('POST', { entityId, entityUpdatedAt, kind, type, value, isPrimary }))
}

export function updateContactPoint(
  row: ContactPointItem,
  entityUpdatedAt: string,
  changes: Partial<Omit<ContactPointValues, 'kind'>>,
) {
  const { type, value, isPrimary } = changes
  const body = {
    id: row.id,
    entityUpdatedAt,
    type: type !== row.type ? type : undefined,
    value: value !== row.value ? value : undefined,
    isPrimary: isPrimary !== row.isPrimary ? isPrimary : undefined,
  }
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), () =>
    request<SaveResponse>(endpoint, jsonRequest('PUT', body)))
}

export function deleteContactPoint(row: ContactPointItem, entityUpdatedAt: string) {
  const query = new URLSearchParams({ id: row.id, entityUpdatedAt })
  return withScopedApiRequestHeaders(buildOptimisticLockHeader(row.updatedAt), () =>
    request<DeleteResponse>(`${endpoint}?${query}`, { method: 'DELETE' }))
}

export async function runContactPointMutation<T>(
  runGuardedMutation: GuardedMutationRunner,
  operation: () => Promise<T>,
  context: { entityId: string; kind: ContactPointKind; operation: string; rowId?: string },
  signal: AbortSignal,
): Promise<T> {
  const reconcile = context.operation === 'reconcile'
  const resourceKind = reconcile ? CONTACT_POINT_RECONCILE_RESOURCE_KIND : CONTACT_POINT_RESOURCE_KIND
  const resourceId = reconcile ? context.entityId : context.rowId
  let entered = false
  try {
    return await runGuardedMutation(() => {
      signal.throwIfAborted()
      entered = true
      return operation()
    }, { ...context, resourceKind, resourceId })
  } catch (failure) {
    if (!entered && !signal.aborted && failure instanceof Error && !('status' in failure)) {
      throw createCrudFormError(failure.message, undefined, { status: 422 })
    }
    throw failure
  }
}
