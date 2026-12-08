import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveEntityAclRequirement } from '@open-mercato/core/modules/entities/lib/entityAcl'
import { classifyRecordsEntity } from '@open-mercato/core/modules/entities/lib/entityClassification'
import {
  RECORDS_MANAGE_FEATURE,
  RECORDS_VIEW_FEATURE,
  deriveCustomEntityRecordFeature,
} from '@open-mercato/core/modules/entities/lib/recordFeatures'
import { attachmentAccessSubjectFeaturesSchema } from '../data/validators'
import { getAttachmentAccessRegistry, matchesAttachmentAccessSelector } from './access-registry'
import type { AttachmentAccessAction, AttachmentAccessSubject } from './access-types'

export type AttachmentParentEntityAction = 'view' | 'manage'

export type AttachmentParentEntityAccessResult =
  | { ok: true; via: 'resolver' | 'entity_acl' | 'custom_entity' | 'superadmin' }
  | { ok: false; status: 401 | 403; reason: string }

type AttachmentParentEntityRule = {
  view: readonly string[]
  manage: readonly string[]
  matchAny?: boolean
  platformOnly?: boolean
}

/**
 * Attachment-specific parent-entity ACL mappings kept local to the attachments
 * module so `entities/lib/entityAcl.ts` is not widened for `/api/entities/*`.
 * Includes attachments' own entities, legacy dot-form aliases, polymorphic
 * parent owners, and first-party modules that store attachments without an
 * entry in `entities/lib/entityAcl.ts`.
 */
const ATTACHMENT_PARENT_ENTITY_OVERRIDES: Record<string, AttachmentParentEntityRule> = {
  'attachments:library': {
    view: ['attachments.view'],
    manage: ['attachments.manage'],
  },
  'attachments.attachment': {
    view: ['attachments.view'],
    manage: ['attachments.manage'],
  },
  'attachments:attachment_document_extraction': {
    view: ['attachments.view'],
    manage: ['attachments.manage'],
  },
  'attachments:attachment_document_section': {
    view: ['attachments.view'],
    manage: ['attachments.manage'],
  },
  'directory.organization': {
    view: ['directory.organizations.view'],
    manage: ['directory.organizations.manage'],
  },
  'sync_excel:upload': {
    view: ['sync_excel.view'],
    manage: ['sync_excel.run'],
  },
  'resources:resources_resource': {
    view: ['resources.view'],
    manage: ['resources.manage_resources'],
  },
  'forms:theme-logo': {
    view: ['forms.view'],
    manage: ['forms.design'],
  },
  'catalog:catalog_offer': {
    view: ['catalog.products.view'],
    manage: ['catalog.products.manage'],
  },
  'sales:sales_channel': {
    view: ['sales.channels.view'],
    manage: ['sales.channels.manage'],
  },
  // AI chat composer uploads (see packages/ui/src/ai/upload-adapter.ts)
  'ai-chat-draft': {
    view: ['ai_assistant.view'],
    manage: ['ai_assistant.view'],
  },
  'ai_assistant:chat_attachment': {
    view: ['ai_assistant.view'],
    manage: ['ai_assistant.view'],
  },
}

export type AttachmentParentFeatureReader = (
  em: EntityManager,
  scope: { recordId: string; tenantId: string; organizationId: string },
  action: AttachmentParentEntityAction,
) => Promise<string | null>

const POLYMORPHIC_PARENT_READERS = new Map([
  ['customers:customer_entity', 'attachmentParentFeature.customers'],
  ['sales:sales_note', 'attachmentParentFeature.sales'],
])

export function attachmentParentCacheRecordId(entityId: string, recordId: string | null | undefined) {
  return POLYMORPHIC_PARENT_READERS.has(entityId.trim()) ? recordId : null
}

export function mapAttachmentActionToParentAction(
  action: AttachmentAccessAction,
): AttachmentParentEntityAction {
  return action === 'delete' || action === 'reassign' ? 'manage' : 'view'
}

function checkRuleFeatures(
  rule: AttachmentParentEntityRule,
  action: AttachmentParentEntityAction,
  subject: Pick<AttachmentAccessSubject, 'userFeatures' | 'isSuperAdmin'>,
): boolean {
  if (rule.platformOnly && !subject.isSuperAdmin) return false
  const required = rule[action]
  if (required.length === 0) return true
  if (rule.matchAny) {
    if (subject.isSuperAdmin) return true
    return required.some((feature) =>
      authorizeFeatures([feature], {
        grantedFeatures: subject.userFeatures,
        unrestricted: false,
      }),
    )
  }
  return authorizeFeatures(required, {
    grantedFeatures: subject.userFeatures,
    unrestricted: subject.isSuperAdmin,
  })
}

function hasDedicatedOwnerResolver(entityId: string): boolean {
  const registry = getAttachmentAccessRegistry()
  if (registry.invalid) return false
  return registry.resolvers.some((resolver) => {
    const target = resolver.targetEntity?.trim()
    if (!target || target === '*') return false
    return matchesAttachmentAccessSelector(target, entityId)
  })
}

export async function evaluateAttachmentParentEntityAccess(input: {
  entityId: string
  recordId?: string | null
  action: AttachmentParentEntityAction
  subject: Pick<AttachmentAccessSubject, 'userFeatures' | 'isSuperAdmin' | 'tenantId' | 'organizationId'>
  em?: EntityManager | null
  container?: Pick<AwilixContainer, 'resolve'>
  hasDedicatedResolver?: boolean
  cache?: Map<string, Promise<AttachmentParentEntityAccessResult>>
}): Promise<AttachmentParentEntityAccessResult> {
  const normalizedEntityId = typeof input.entityId === 'string' ? input.entityId.trim() : ''
  if (!normalizedEntityId) {
    return input.subject.isSuperAdmin
      ? { ok: true, via: 'superadmin' }
      : { ok: false, status: 403, reason: 'invalid_parent_entity' }
  }

  const cacheKey = JSON.stringify([
    normalizedEntityId,
    attachmentParentCacheRecordId(normalizedEntityId, input.recordId),
    input.action,
    input.subject.isSuperAdmin,
    input.subject.tenantId,
    input.subject.organizationId,
    input.hasDedicatedResolver === true,
    input.subject.userFeatures,
  ])
  const cached = input.cache?.get(cacheKey)
  if (cached) return cached

  const evaluate = async (): Promise<AttachmentParentEntityAccessResult> => {
    const readerKey = POLYMORPHIC_PARENT_READERS.get(normalizedEntityId)
    if (readerKey) {
      if (input.subject.isSuperAdmin) return { ok: true, via: 'superadmin' }
      const { recordId, em, container } = input
      const { tenantId, organizationId } = input.subject
      if (recordId && tenantId && organizationId && em && container) {
        try {
          const reader = tryResolve<AttachmentParentFeatureReader>(container, readerKey)
          const feature = await reader?.(em, { recordId, tenantId, organizationId }, input.action)
          if (feature && authorizeFeatures([feature], {
            grantedFeatures: input.subject.userFeatures,
            unrestricted: false,
          })) return { ok: true, via: 'entity_acl' }
        } catch (error) {
          getTelemetryRuntime()?.reportError(error, { module: 'attachments', code: 'attachments.parent_feature_failed' })
        }
      }
      return { ok: false, status: 403, reason: 'parent_entity_access_denied' }
    }

    const override = ATTACHMENT_PARENT_ENTITY_OVERRIDES[normalizedEntityId]
    if (override) {
      return checkRuleFeatures(override, input.action, input.subject)
        ? { ok: true, via: 'entity_acl' }
        : { ok: false, status: 403, reason: 'parent_entity_access_denied' }
    }

    const declared = resolveEntityAclRequirement(normalizedEntityId)
    if (declared) {
      return checkRuleFeatures(declared, input.action, input.subject)
        ? { ok: true, via: 'entity_acl' }
        : { ok: false, status: 403, reason: 'parent_entity_access_denied' }
    }

    // Dedicated row-level owner resolvers (e.g. messages:message, documents:document)
    // govern access in `evaluateAttachmentAccess` when registered.
    if (input.hasDedicatedResolver === true || hasDedicatedOwnerResolver(normalizedEntityId)) {
      return { ok: true, via: 'resolver' }
    }

    if (input.em) {
      try {
        const classification = await classifyRecordsEntity(input.em, normalizedEntityId, {
          tenantId: input.subject.tenantId,
          organizationId: input.subject.organizationId,
        })
        if (classification.kind === 'custom') {
          const requiredFeatures = [
            input.action === 'manage' ? RECORDS_MANAGE_FEATURE : RECORDS_VIEW_FEATURE,
          ]
          if (classification.restricted) {
            requiredFeatures.push(deriveCustomEntityRecordFeature(normalizedEntityId, input.action))
          }
          return authorizeFeatures(requiredFeatures, {
            grantedFeatures: input.subject.userFeatures,
            unrestricted: input.subject.isSuperAdmin,
          })
            ? { ok: true, via: 'custom_entity' }
            : { ok: false, status: 403, reason: 'parent_entity_access_denied' }
        }
      } catch {
        // Fail closed below if custom-entity classification fails for non-superadmins.
      }
    }

    if (input.subject.isSuperAdmin) {
      return { ok: true, via: 'superadmin' }
    }
    return { ok: false, status: 403, reason: 'unregistered_parent_entity' }
  }

  const pending = evaluate()
  input.cache?.set(cacheKey, pending)
  return pending
}

type ParentEntityRbacService = {
  loadAcl(subject: string, scope: { tenantId: string | null; organizationId: string | null }): Promise<{
    isSuperAdmin?: boolean
    organizations?: string[] | null
    features?: string[]
  } | null>
  getEffectiveFeatures?: (
    subject: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<string[]>
}

export async function authorizeAttachmentParentEntityRequest(input: {
  container: Pick<AwilixContainer, 'resolve'>
  em?: EntityManager | null
  auth: AuthContext | null | undefined
  entityId: string
  recordId?: string | null
  action: AttachmentParentEntityAction
  tenantId?: string | null
  organizationId?: string | null
}): Promise<AttachmentParentEntityAccessResult> {
  const { auth } = input
  if (!auth?.sub) {
    return { ok: false, status: 401, reason: 'authentication_required' }
  }
  const scope = {
    tenantId: input.tenantId ?? auth.tenantId ?? null,
    organizationId: input.organizationId ?? auth.orgId ?? null,
  }
  let rbac: ParentEntityRbacService | null = null
  try {
    rbac = input.container.resolve<ParentEntityRbacService>('rbacService')
  } catch {
    rbac = null
  }
  if (!rbac || typeof rbac.loadAcl !== 'function') {
    return { ok: false, status: 403, reason: 'rbac_unavailable' }
  }
  let acl: Awaited<ReturnType<ParentEntityRbacService['loadAcl']>>
  let userFeatures: string[]
  try {
    acl = await rbac.loadAcl(auth.sub, scope)
    if (!acl || typeof acl.isSuperAdmin !== 'boolean') {
      return { ok: false, status: 403, reason: 'invalid_subject_projection' }
    }
    if (
      !acl.isSuperAdmin &&
      acl.organizations &&
      scope.organizationId &&
      !acl.organizations.includes(scope.organizationId) &&
      !acl.organizations.includes('__all__')
    ) {
      return { ok: false, status: 403, reason: 'organization_scope_denied' }
    }
    const rawFeatures =
      typeof rbac.getEffectiveFeatures === 'function'
        ? await rbac.getEffectiveFeatures(auth.sub, scope)
        : Array.isArray(acl.features)
          ? acl.features
          : []
    userFeatures = attachmentAccessSubjectFeaturesSchema.parse(rawFeatures)
  } catch {
    return { ok: false, status: 403, reason: 'subject_projection_failed' }
  }

  let em = input.em ?? null
  if (!em) {
    try {
      em = input.container.resolve<EntityManager>('em')
    } catch {
      em = null
    }
  }

  return evaluateAttachmentParentEntityAccess({
    entityId: input.entityId,
    recordId: input.recordId,
    container: input.container,
    action: input.action,
    subject: {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      isSuperAdmin: acl.isSuperAdmin,
      userFeatures: Object.freeze([...userFeatures]),
    },
    em,
  })
}
