import { OPTIMISTIC_LOCK_CONFLICT_CODE } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import { RECORD_LOCK_CONFLICT_CODE } from '@open-mercato/ui/backend/utils/optimisticLock'
import { normalizeCrudServerError } from '@open-mercato/ui/backend/utils/serverErrors'
import { contactPointIdentityKey, projectionIdentityKey } from '../../lib/contactPoints/canonical'
import {
  CONTACT_POINT_DUPLICATE_CODE,
  CONTACT_POINT_LIMIT_CODE,
  CONTACT_POINT_RECONCILIATION_REQUIRED_CODE,
  CONTACT_POINT_RECONCILE_RESOURCE_KIND,
  CONTACT_POINT_RESOURCE_KIND,
  CONTACT_POINT_TARGET_MISMATCH_CODE,
  CONTACT_POINT_UNREADABLE_CODE,
} from '../../lib/contactPoints/constants'
import type { ContactPointKind, PrimaryEntry, ReconcileResponse } from './contactPointsApi'

export function effectivePrimaryKey(kind: ContactPointKind, entry: PrimaryEntry | null): string | null {
  if (!entry) return null
  return entry.pending ? projectionIdentityKey(kind, entry.value) : contactPointIdentityKey(entry)
}

export class ContactPointReview extends Error {
  constructor(message: string, readonly kind: ContactPointKind, readonly primaryKey: string | null) { super(message) }
}

type ContactPointError =
  | { type: 'record-conflict' | 'target-mismatch' | 'duplicate' | 'limit' | 'not-found' | 'unreadable' | 'unavailable' | 'guard' | 'unknown' }
  | { type: 'reconciliation-required'; kind: ContactPointKind }
  | { type: 'field-errors'; fieldErrors: Record<string, string> }

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

export function classifyContactPointError(error: unknown): ContactPointError {
  if (!isRecord(error) || typeof error.status !== 'number') return { type: 'unknown' }
  const { status } = error
  const body = isRecord(error.body) ? error.body : error
  if (status === 409) {
    switch (body.code) {
      case OPTIMISTIC_LOCK_CONFLICT_CODE:
      case RECORD_LOCK_CONFLICT_CODE:
        return { type: 'record-conflict' }
      case CONTACT_POINT_TARGET_MISMATCH_CODE:
        return { type: 'target-mismatch' }
      case CONTACT_POINT_DUPLICATE_CODE:
        return { type: 'duplicate' }
      case CONTACT_POINT_RECONCILIATION_REQUIRED_CODE:
        if (body.kind === 'email' || body.kind === 'phone') return { type: 'reconciliation-required', kind: body.kind }
    }
  }
  if (status === 422) {
    if (body.code === CONTACT_POINT_LIMIT_CODE) return { type: 'limit' }
    if (isRecord(body.fieldErrors)) {
      const entries = Object.entries(body.fieldErrors).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      if (entries.length) return { type: 'field-errors', fieldErrors: Object.fromEntries(entries) }
    }
  }
  if (status === 404) return { type: 'not-found' }
  if (status === 500 && body.code === CONTACT_POINT_UNREADABLE_CODE) return { type: 'unreadable' }
  if (status === 503) return { type: 'unavailable' }
  return { type: status >= 400 && status < 500 ? 'guard' : 'unknown' }
}

export function contactPointProblemMessage(problem: ContactPointError, failure: unknown, t: TranslateWithFallbackFn): string {
  const prefix = 'customers.contactPoints.'
  switch (problem.type) {
    case 'duplicate': case 'limit': return t(prefix + 'errors.' + problem.type)
    case 'target-mismatch': return t(prefix + 'errors.targetMismatch')
    case 'not-found': return t(prefix + 'errors.notFound')
    case 'reconciliation-required': return t(prefix + 'errors.reconciliationRequired')
    case 'field-errors': return Object.values(problem.fieldErrors).join(' ')
    case 'guard': return normalizeCrudServerError(failure).message ?? t(prefix + 'saveError')
    default: return t(prefix + 'saveError')
  }
}

type DraftSnapshot = {
  formVersion: string | null | undefined
  formProjection: ReconcileResponse['projection']
}

type ReconcileVersion = Pick<ReconcileResponse, 'entityUpdatedAt' | 'previousEntityUpdatedAt' | 'projection'>

export function shouldFastForwardDraft({ formVersion, formProjection, response }: DraftSnapshot & { response: ReconcileVersion }) {
  return response.previousEntityUpdatedAt !== response.entityUpdatedAt
    && formVersion === response.previousEntityUpdatedAt
    && formProjection.email === response.projection.email
    && formProjection.phone === response.projection.phone
}

export type ContactPointParentChange =
  | { source: 'write'; entityUpdatedAt: string; projectionChanged: ContactPointKind[] }
  | ({ source: 'reconcile' } & ReconcileVersion)

export function decideContactPointParentChange({
  dirty, formVersion, formProjection, change,
}: DraftSnapshot & { dirty: boolean; change: ContactPointParentChange }): 'reload' | 'notice' | 'advance' | 'none' {
  if (!dirty) return formVersion === change.entityUpdatedAt ? 'none' : 'reload'
  if (change.source === 'write') return change.projectionChanged.length ? 'notice' : 'none'
  return shouldFastForwardDraft({ formVersion, formProjection, response: change }) ? 'advance' : 'none'
}

type ProfileContactFields = { id: string; primaryEmail?: string | null; primaryPhone?: string | null }

export function resolveContactPointProfileUpdate<Profile extends ProfileContactFields>(
  change: ContactPointParentChange,
  entityId: string | undefined,
  form: { id: string | undefined; record: Profile | undefined; version: string | null | undefined; dirty: boolean },
) {
  const { record } = form
  if (!record || record.id !== entityId || form.id !== entityId) return { action: 'none' } as const
  const action = decideContactPointParentChange({
    change,
    dirty: form.dirty,
    formVersion: form.version,
    formProjection: { email: record.primaryEmail ?? null, phone: record.primaryPhone ?? null },
  })
  if (action === 'advance') {
    return { action, form: { ...form, version: change.entityUpdatedAt }, reconciledVersion: { record, token: change.entityUpdatedAt } } as const
  }
  if (action === 'notice') return { action, entityId: record.id } as const
  return { action } as const
}

export function contactPointGuardContext(payload?: Record<string, unknown>) {
  const resourceKind = payload?.resourceKind
  if (resourceKind !== CONTACT_POINT_RESOURCE_KIND && resourceKind !== CONTACT_POINT_RECONCILE_RESOURCE_KIND) return
  const resourceId = typeof payload?.resourceId === 'string' ? payload.resourceId : undefined
  return {
    formId: `${resourceKind}:${resourceId ?? `new:${payload?.entityId}`}`,
    resourceKind, resourceId, personId: undefined, companyId: undefined, data: null,
    operation: payload?.operation === 'make-primary' || payload?.operation === 'reconcile' ? 'update' : payload?.operation,
  }
}
