import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Attachment, AttachmentPartition } from '../data/entities'
import { attachmentAccessDecisionSchema, attachmentAccessRequirementsSchema, attachmentAccessSubjectFeaturesSchema } from '../data/validators'
import { checkAttachmentAccess } from './access'
import {
  collectAttachmentAccessTargets,
  getAttachmentAccessRegistry,
  matchesAttachmentAccessResolver,
  matchesAttachmentAccessSelector,
  matchesAttachmentAccessTargets,
} from './access-registry'
import type {
  AttachmentAccessAction, AttachmentAccessDecision, AttachmentAccessPartition,
  AttachmentAccessRecord, AttachmentAccessRequirement, AttachmentAccessSubject, AttachmentAccessTarget,
} from './access-types'
import {
  evaluateAttachmentParentEntityAccess,
  mapAttachmentActionToParentAction,
  type AttachmentParentEntityAccessResult,
  type AttachmentParentFeatureCache,
} from './parent-entity-access'

const logger = createLogger('attachments').child({ component: 'access' })
const DEFAULT_TIMEOUT_MS = 1500

// Keep established byte policies enforceable even on legacy partitions that
// have not persisted their requirements and when the owner module is disabled.
const BYTE_OWNER_REQUIREMENTS: readonly AttachmentAccessRequirement[] = [
  { resolverId: 'documents.document-attachments', targetEntity: 'documents:document' },
  { resolverId: 'messages.message-attachments', targetEntity: 'messages:message' },
]

type RbacProjectionService = {
  loadAcl(subject: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin: boolean; organizations: string[] | null
  }>
  getEffectiveFeatures(subject: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<string[]>
}

export type AttachmentAccessContext = {
  container: AwilixContainer
  subjects: Map<string, Promise<AttachmentAccessSubject>>
  resolverCaches: Map<string, Map<string, unknown>>
  parentFeatureCache?: AttachmentParentFeatureCache
  parentEntityCache?: Map<string, Promise<AttachmentParentEntityAccessResult>>
}

export function createAttachmentAccessContext(container: AwilixContainer): AttachmentAccessContext {
  return { container, subjects: new Map(), resolverCaches: new Map(), parentEntityCache: new Map(), parentFeatureCache: new Map() }
}

export type AttachmentAccessResult = AttachmentAccessDecision & { protected: boolean }

class AccessTimeout extends Error {}

async function withinBudget<Result>(work: () => Promise<Result>, timeoutMs: number, controller: AbortController): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new AccessTimeout('[internal] Attachment access evaluation timed out'))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function projectSubject(
  context: AttachmentAccessContext,
  auth: NonNullable<AuthContext>,
  attachment: Pick<AttachmentAccessRecord, 'tenantId' | 'organizationId'>,
): Promise<AttachmentAccessSubject> {
  const scope = {
    tenantId: attachment.tenantId ?? auth.tenantId ?? null,
    organizationId: attachment.organizationId ?? auth.orgId ?? null,
  }
  const key = JSON.stringify([auth.sub, scope.tenantId, scope.organizationId])
  let pending = context.subjects.get(key)
  if (!pending) {
    pending = (async () => {
      const rbac = context.container.resolve<RbacProjectionService>('rbacService')
      const acl = await rbac.loadAcl(auth.sub, scope)
      const userFeatures = attachmentAccessSubjectFeaturesSchema.parse(await rbac.getEffectiveFeatures(auth.sub, scope))
      if (typeof acl.isSuperAdmin !== 'boolean') {
        throw new Error('[internal] Invalid attachment subject projection')
      }
      if (!acl.isSuperAdmin && acl.organizations && scope.organizationId
        && !acl.organizations.includes(scope.organizationId) && !acl.organizations.includes('__all__')) {
        throw new Error('[internal] Attachment subject is outside its current organization grants')
      }
      return Object.freeze({
        auth: Object.freeze({
          sub: auth.sub, tenantId: scope.tenantId, orgId: scope.organizationId,
          isApiKey: auth.isApiKey === true, userId: auth.userId, keyId: auth.keyId,
          isSuperAdmin: acl.isSuperAdmin,
        }),
        ...scope,
        userFeatures: Object.freeze([...userFeatures]),
        isSuperAdmin: acl.isSuperAdmin,
      })
    })()
    context.subjects.set(key, pending)
  }
  return pending
}

export type ProjectedAttachmentAccessSubjectResult =
  | { ok: true; subject: AttachmentAccessSubject }
  | { ok: false; status: 403 | 504; reason: 'subject_projection_failed' }

export async function projectAttachmentAccessSubject(
  context: AttachmentAccessContext,
  auth: NonNullable<AuthContext>,
  scope: { tenantId?: string | null; organizationId?: string | null },
  options?: { deadline?: number; action?: AttachmentAccessAction },
): Promise<ProjectedAttachmentAccessSubjectResult> {
  const remainingMs = options?.deadline === undefined ? DEFAULT_TIMEOUT_MS : options.deadline - Date.now()
  if (remainingMs <= 0) {
    return { ok: false, status: 504, reason: 'subject_projection_failed' }
  }
  const timeoutMs = Math.min(DEFAULT_TIMEOUT_MS, remainingMs)
  const scopedScope = {
    tenantId: scope.tenantId ?? null,
    organizationId: scope.organizationId ?? null,
  }
  try {
    const subject = await withinBudget(
      () => projectSubject(context, auth, scopedScope),
      timeoutMs,
      new AbortController(),
    )
    return { ok: true, subject }
  } catch (error) {
    getTelemetryRuntime()?.reportError(new Error('[internal] Attachment subject projection failed'), {
      module: 'attachments',
      code: 'attachments.subject_projection_failed',
      attributes: { action: options?.action ?? 'metadata' },
    })
    return {
      ok: false,
      status: error instanceof AccessTimeout ? 504 : 403,
      reason: 'subject_projection_failed',
    }
  }
}

export const ORGANIZATION_BRANDING_LOGO_CHECKER_KEY = 'attachmentOrganizationBrandingLogoChecker'

export type OrganizationBrandingLogoChecker = (input: {
  em: EntityManager
  tenantId: string
  organizationId: string
  attachmentId: string
}) => Promise<boolean>

const BRANDING_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

async function isCurrentOrganizationLogo(
  context: AttachmentAccessContext,
  em: EntityManager | undefined,
  auth: NonNullable<AuthContext>,
  attachment: AttachmentAccessRecord,
): Promise<boolean> {
  const { tenantId, organizationId } = attachment
  if (auth.isApiKey || !tenantId || !organizationId || tenantId !== auth.tenantId || organizationId !== auth.orgId
    || attachment.entityId !== 'directory.organization' || attachment.recordId !== organizationId
    || !BRANDING_IMAGE_TYPES.has(attachment.mimeType ?? '')) return false
  const resolvedEm = em ?? tryResolve<EntityManager>(context.container, 'em')
  const checker = tryResolve<OrganizationBrandingLogoChecker>(context.container, ORGANIZATION_BRANDING_LOGO_CHECKER_KEY)
  if (!resolvedEm || !checker) return false
  try {
    return await checker({ em: resolvedEm, tenantId, organizationId, attachmentId: attachment.id })
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.branding_lookup_failed' })
    return false
  }
}

function resolverCache(context: AttachmentAccessContext, resolverId: string): Map<string, unknown> {
  let cache = context.resolverCaches.get(resolverId)
  if (!cache) {
    cache = new Map()
    context.resolverCaches.set(resolverId, cache)
  }
  return cache
}

/**
 * Lets resolvers load the owners of a whole batch at once before the per-row
 * evaluation. It never decides anything: a failure is reported and the following
 * `evaluateAttachmentAccess` calls answer (and fail closed) on their own.
 */
export async function prefetchAttachmentAccess(input: {
  auth: NonNullable<AuthContext>
  attachments: readonly AttachmentAccessRecord[]
  action: AttachmentAccessAction
  context: AttachmentAccessContext
  em?: EntityManager
}): Promise<void> {
  const { auth, action, context, em } = input
  const resolvers = getAttachmentAccessRegistry().resolvers.filter((resolver) => resolver.prefetch)
  if (!resolvers.length) return
  const scopes = new Map<string, { scope: AttachmentAccessRecord; rows: { partitionCode: string; targets: readonly AttachmentAccessTarget[] }[] }>()
  for (const attachment of input.attachments) {
    const key = JSON.stringify([attachment.tenantId ?? null, attachment.organizationId ?? null])
    const group = scopes.get(key) ?? { scope: attachment, rows: [] }
    group.rows.push({ partitionCode: attachment.partitionCode, targets: collectAttachmentAccessTargets(attachment) })
    scopes.set(key, group)
  }
  for (const { scope, rows } of scopes.values()) {
    for (const resolver of resolvers) {
      const targets = rows
        .filter((row) => matchesAttachmentAccessResolver(resolver, row.partitionCode, row.targets, action))
        .flatMap((row) => row.targets)
        .filter((target) => matchesAttachmentAccessSelector(resolver.targetEntity ?? '*', target.entityId))
      if (!targets.length) continue
      const controller = new AbortController()
      try {
        await withinBudget(async () => resolver.prefetch?.(Object.freeze({
          action, targets, em, container: context.container,
          subject: await projectSubject(context, auth, scope),
          cache: resolverCache(context, resolver.id), signal: controller.signal,
        })), resolver.timeoutMs ?? DEFAULT_TIMEOUT_MS, controller)
      } catch {
        controller.abort()
        getTelemetryRuntime()?.reportError(new Error('[internal] Attachment resolver prefetch failed'), {
          module: 'attachments', code: 'attachments.resolver_prefetch_failed', attributes: { resolverId: resolver.id, action },
        })
      }
    }
  }
}

export async function evaluateAttachmentAccess(input: {
  auth: AuthContext | undefined
  attachment: AttachmentAccessRecord
  partition: AttachmentAccessPartition
  action: AttachmentAccessAction
  context?: AttachmentAccessContext | null
  em?: EntityManager
  requireAuthForPublic?: boolean
  commitBoundary?: boolean
  requirePrivateReadFeature?: boolean
  requireParentEntityAccess?: boolean
  requireAllParentEntities?: boolean
  allowOrganizationLogoRender?: boolean
}): Promise<AttachmentAccessResult> {
  const { auth, attachment, partition, action, context, em, commitBoundary } = input
  const baseline = checkAttachmentAccess(auth, attachment as Attachment, partition as AttachmentPartition, { requireAuthForPublic: input.requireAuthForPublic })
  if (!baseline.ok) return { ok: false, status: baseline.status === 401 ? 401 : 403, reason: 'scope', protected: false }
  const deny = (status: 401 | 403 | 404 | 504, reason: string, resolverId?: string): AttachmentAccessResult => {
    logger.info('Attachment owner access denied', { resolverId, action, attachmentId: attachment.id, reason })
    return { ok: false, status, reason, protected: true }
  }
  const registry = getAttachmentAccessRegistry()
  if (registry.invalid) return deny(403, 'invalid_registry')
  const parsedRequirements = attachmentAccessRequirementsSchema.safeParse(partition.accessResolverRequirements ?? [])
  if (!parsedRequirements.success) return deny(403, 'invalid_requirements')
  const targets = collectAttachmentAccessTargets(attachment)
  const isByteRead = input.requirePrivateReadFeature === true && (action === 'read' || action === 'render')
  const requirements = [
    ...(isByteRead ? BYTE_OWNER_REQUIREMENTS : []),
    ...parsedRequirements.data,
    ...registry.protectedTargets.filter((target) => matchesAttachmentAccessSelector(target.targetPartition, partition.code)),
  ].filter((requirement) => matchesAttachmentAccessTargets(requirement.targetEntity, targets))
  const resolvers = registry.resolvers.filter((resolver) => matchesAttachmentAccessResolver(resolver, partition.code, targets, action))
  const hasOwnerPolicy = requirements.length > 0 || resolvers.length > 0
  const requiresReadFeature = isByteRead && !partition.isPublic
  const requiresParentEntityAccess = input.requireParentEntityAccess === true
  if (!hasOwnerPolicy && !requiresReadFeature && !requiresParentEntityAccess) return { ok: true, protected: false }
  if (!auth) return deny(401, 'authentication_required')
  for (const requirement of requirements) {
    const requiredTargets = targets.filter((target) => matchesAttachmentAccessSelector(requirement.targetEntity, target.entityId))
    const provider = resolvers.find((resolver) => resolver.id === requirement.resolverId)
    if (!provider || (requiredTargets.length
      ? requiredTargets.some((target) => !matchesAttachmentAccessSelector(provider.targetEntity ?? '*', target.entityId))
      : (provider.targetEntity ?? '*') !== '*')) return deny(403, 'required_resolver_missing', requirement.resolverId)
    if (targets.some((target) => matchesAttachmentAccessSelector(requirement.targetEntity, target.entityId) && !target.recordId)) {
      return deny(403, 'invalid_owner', requirement.resolverId)
    }
  }
  if (!context) return deny(403, 'policy_context_missing')
  let subject: AttachmentAccessSubject
  try {
    subject = await withinBudget(() => projectSubject(context, auth, attachment), DEFAULT_TIMEOUT_MS, new AbortController())
  } catch (error) {
    getTelemetryRuntime()?.reportError(new Error('[internal] Attachment subject projection failed'), {
      module: 'attachments', code: 'attachments.subject_projection_failed', attributes: { attachmentId: attachment.id, action },
    })
    return deny(error instanceof AccessTimeout ? 504 : 403, 'subject_projection_failed')
  }
  const liveBaseline = checkAttachmentAccess({ ...auth, roles: [], isSuperAdmin: subject.isSuperAdmin }, attachment as Attachment, partition as AttachmentPartition, { requireAuthForPublic: input.requireAuthForPublic })
  if (!liveBaseline.ok) return deny(403, 'current_scope')
  if (
    requiresReadFeature && !hasOwnerPolicy && attachment.tenantId == null && attachment.organizationId == null
    && !subject.isSuperAdmin
  ) return deny(403, 'global_private_attachment')
  // Only the active branding asset can bypass generic read features. Keep the
  // live scope and every registered resolver mandatory, even for this asset.
  const isBranding = action === 'render' && requiresReadFeature && input.allowOrganizationLogoRender === true
    && await isCurrentOrganizationLogo(context, em, auth, attachment)
  if (requiresReadFeature && !isBranding && !authorizeFeatures(['attachments.view'], {
    grantedFeatures: subject.userFeatures, unrestricted: subject.isSuperAdmin,
  })) return deny(403, 'read_feature_required')
  for (const resolver of resolvers) {
    const controller = new AbortController()
    const cache = resolverCache(context, resolver.id)
    try {
      const raw = await withinBudget(() => resolver.resolve(Object.freeze({
        action, subject, commitBoundary,
        attachment: Object.freeze({
          id: attachment.id, entityId: attachment.entityId, recordId: attachment.recordId,
          partitionCode: attachment.partitionCode, tenantId: attachment.tenantId,
          organizationId: attachment.organizationId, fileName: attachment.fileName, mimeType: attachment.mimeType,
        }),
        partition: Object.freeze({
          code: partition.code, isPublic: partition.isPublic,
          tenantId: partition.tenantId, organizationId: partition.organizationId,
        }),
        targets, container: context.container, em, cache, signal: controller.signal,
      })), resolver.timeoutMs ?? DEFAULT_TIMEOUT_MS, controller)
      const decision = attachmentAccessDecisionSchema.parse(raw)
      if (!decision.ok) return deny(decision.status, decision.reason, resolver.id)
    } catch (error) {
      controller.abort()
      getTelemetryRuntime()?.reportError(new Error(error instanceof AccessTimeout
        ? '[internal] Attachment resolver exceeded its time budget'
        : '[internal] Attachment resolver failed or returned an invalid decision'), {
        module: 'attachments', code: 'attachments.resolver_failed',
        attributes: { resolverId: resolver.id, attachmentId: attachment.id, action },
      })
      return deny(error instanceof AccessTimeout ? 504 : 403, error instanceof AccessTimeout ? 'resolver_timeout' : 'resolver_failed', resolver.id)
    }
  }
  if (requiresParentEntityAccess && !isBranding) {
    let resolvedEm = em ?? null
    if (!resolvedEm) {
      try {
        resolvedEm = context.container.resolve<EntityManager>('em')
      } catch (error) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'attachments',
          code: 'attachments.em_resolve_failed',
          attributes: { attachmentId: attachment.id, action },
        })
        resolvedEm = null
      }
    }
    const primaryEntityId = typeof attachment.entityId === 'string' ? attachment.entityId.trim() : ''
    const parents = input.requireAllParentEntities && targets.length > 0
      ? targets
      : [{ entityId: primaryEntityId, recordId: attachment.recordId }]
    for (const parent of parents) {
      const hasDedicatedResolver = parent.entityId.length > 0 && resolvers.some((resolver) => {
        const target = resolver.targetEntity?.trim()
        return Boolean(target && target !== '*' && matchesAttachmentAccessSelector(target, parent.entityId))
      })
      const parentDecision = await evaluateAttachmentParentEntityAccess({
        ...parent,
        container: context.container,
        action: mapAttachmentActionToParentAction(action),
        subject,
        em: resolvedEm,
        hasDedicatedResolver: input.requireAllParentEntities ? hasDedicatedResolver : hasDedicatedResolver || undefined,
        cache: context.parentEntityCache,
        featureCache: context.parentFeatureCache,
      })
      if (!parentDecision.ok) return deny(parentDecision.status, parentDecision.reason)
    }
  }
  return { ok: true, protected: hasOwnerPolicy || requiresReadFeature || requiresParentEntityAccess }
}
