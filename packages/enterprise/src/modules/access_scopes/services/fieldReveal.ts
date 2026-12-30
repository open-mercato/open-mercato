import type { AwilixContainer } from 'awilix'
import { createRecordReadGuard, type PrincipalAccessSubject } from '@open-mercato/shared/lib/access'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES, type AccessScopeFieldRevealInput } from '../data/validators'
import { resolveGovernedField } from '../lib/fieldAccess'
import { resolveAccessSubjectPrincipalId } from '../lib/principal'
import { getAccessScopeEntityBindings } from '../lib/registry'
import {
  defaultLoadFieldWriteTargets,
  defaultResolveFieldAccess,
  type FieldAccessResolverFactory,
  type FieldWriteTargetLoader,
} from './fieldWrites'

const logger = createLogger('access_scopes.field_reveal')

export const FIELD_REVEALED_EVENT = 'access_scopes.field.revealed'

/** Audit payload of a reveal: who, which record and which field. Never the value. */
export type FieldRevealedEventPayload = {
  tenantId: string
  organizationId: string | null
  userId: string
  apiKeyId: string | null
  entityId: string
  recordId: string
  field: string
  revealedAt: string
}

export type FieldRevealOutcome =
  | { ok: true; field: string; value: unknown; revealRequiresAction: boolean }
  | { ok: false; status: 403 | 404 | 422 | 503; code: string | null }

export type FieldRevealDeps = {
  resolveFieldAccess: FieldAccessResolverFactory
  loadTargets: FieldWriteTargetLoader
  canReadRecord: (container: AwilixContainer, subject: PrincipalAccessSubject, entityId: string, recordId: string) => Promise<boolean>
  readFeatureOf: (entityId: string) => string | null
  /** Companies where the subject holds the read features (null = every company). */
  readOrganizationsOf: (container: AwilixContainer, subject: PrincipalAccessSubject) => Promise<string[] | null>
  emitRevealed: (container: AwilixContainer, payload: FieldRevealedEventPayload) => Promise<void>
  now: () => Date
}

type EventBusLike = {
  emitEvent: (event: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => Promise<void>
}

const defaultCanReadRecord: FieldRevealDeps['canReadRecord'] = async (container, subject, entityId, recordId) => {
  const guard = createRecordReadGuard(container, subject)
  return guard.canRead(entityId, recordId)
}

type OrganizationScopeRbac = {
  resolveFeatureOrganizationScope?: (
    principalId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ organizations: string[] | null }>
}

const defaultReadOrganizationsOf: FieldRevealDeps['readOrganizationsOf'] = async (container, subject) => {
  const rbac = tryResolve<OrganizationScopeRbac>(container, 'rbacService')
  if (typeof rbac?.resolveFeatureOrganizationScope !== 'function') return []
  const resolved = await rbac.resolveFeatureOrganizationScope(
    resolveAccessSubjectPrincipalId(subject),
    subject.requiredFeatures,
    { tenantId: subject.tenantId },
  )
  return resolved.organizations
}

const defaultEmitRevealed: FieldRevealDeps['emitRevealed'] = async (container, payload) => {
  const bus = tryResolve<EventBusLike>(container, 'eventBus')
  if (!bus) {
    throw new Error('Event bus is unavailable for field reveal audit')
  }
  await bus.emitEvent(FIELD_REVEALED_EVENT, payload, {
    persistent: true,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId,
  })
}

export const defaultFieldRevealDeps: FieldRevealDeps = {
  resolveFieldAccess: defaultResolveFieldAccess,
  loadTargets: defaultLoadFieldWriteTargets,
  canReadRecord: defaultCanReadRecord,
  readFeatureOf: (entityId) => {
    const bindings = getAccessScopeEntityBindings(entityId)
    return bindings?.relationship?.recordFeatures?.read
      ?? bindings?.fields.find((binding) => typeof binding.readFeature === 'string' && binding.readFeature.trim().length > 0)?.readFeature
      ?? null
  },
  readOrganizationsOf: defaultReadOrganizationsOf,
  emitRevealed: defaultEmitRevealed,
  now: () => new Date(),
}

const DENIED = ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.denied

/**
 * Returns the plain value of a protected field when the caller can read the record (row decision with the record
 * type's read feature, and the record's company within the companies where the caller holds that feature) and holds a reveal feature of every policy behind the field in the record's company. A
 * `revealRequiresAction` policy keeps the value masked in lists for holders; this call is that action. Each reveal
 * of a masked or hidden field emits the persistent `access_scopes.field.revealed` audit event (no value).
 */
export async function revealField(
  container: AwilixContainer,
  subject: PrincipalAccessSubject,
  input: AccessScopeFieldRevealInput,
  deps: FieldRevealDeps = defaultFieldRevealDeps,
): Promise<FieldRevealOutcome> {
  const access = await deps.resolveFieldAccess(container, input.entityId, subject.tenantId, subject)
  const field = access ? resolveGovernedField(input.field, access.governed) : null
  if (!access || !field) return { ok: false, status: 422, code: ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.notProtected }
  if (access.derived.has(field)) return { ok: false, status: 422, code: ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.notRevealable }
  const readFeature = deps.readFeatureOf(input.entityId)
  if (!readFeature) return { ok: false, status: 404, code: null }
  const readSubject: PrincipalAccessSubject = { ...subject, requiredFeatures: [readFeature] }
  if (!(await deps.canReadRecord(container, readSubject, input.entityId, input.recordId))) {
    return { ok: false, status: 404, code: null }
  }
  const targets = await deps.loadTargets(container, {
    entityId: input.entityId,
    ids: [input.recordId],
    tenantId: subject.tenantId,
    fields: [field],
  })
  const target = targets.get(input.recordId)
  if (!target) return { ok: false, status: 404, code: null }
  const reach = await deps.readOrganizationsOf(container, readSubject)
  if (target.organizationId) {
    if (reach !== null && !reach.includes(target.organizationId)) return { ok: false, status: 404, code: null }
  } else if (reach !== null) {
    return { ok: false, status: 404, code: null }
  }
  if (!access.canReveal(field, target.organizationId)) return { ok: false, status: 403, code: DENIED }
  const combined = access.governed.get(field) ?? []
  const protectedValue = combined.some((policy) => policy.defaultAccess !== 'read_only')
  if (protectedValue) {
    try {
      await deps.emitRevealed(container, {
        tenantId: subject.tenantId,
        organizationId: target.organizationId,
        userId: subject.userId,
        apiKeyId: subject.apiKeyId ?? null,
        entityId: input.entityId,
        recordId: input.recordId,
        field,
        revealedAt: deps.now().toISOString(),
      })
    } catch (error) {
      logger.error('Field reveal blocked because audit event emission failed', {
        entityId: input.entityId,
        recordId: input.recordId,
        field,
        err: error,
      })
      reportTelemetryError(error, {
        module: 'access_scopes',
        code: 'access_scopes.field_reveal_audit_failed',
        attributes: { entityId: input.entityId, field },
      })
      return { ok: false, status: 503, code: ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.auditUnavailable }
    }
  }
  return {
    ok: true,
    field,
    value: target.stored?.[field] ?? null,
    revealRequiresAction: combined.some((policy) => policy.revealRequiresAction),
  }
}
