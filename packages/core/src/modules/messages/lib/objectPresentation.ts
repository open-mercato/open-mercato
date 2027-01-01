import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ObjectPreviewData } from '@open-mercato/shared/modules/messages/types'
import { filterGrantsByEnabledModules } from '@open-mercato/shared/security/enabledModulesRegistry'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { MessageObject } from '../data/entities'
import { getMessageObjectType } from './message-objects-registry'
import type { MessageScope } from './routeHelpers'

const logger = createLogger('messages').child({ component: 'object-presentation' })

type RbacService = {
  getGrantedFeatures?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<string[]>
  loadAcl?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ) => Promise<{
    isSuperAdmin: boolean
    features: string[]
    organizations: string[] | null
  }>
}

export async function resolveMessageViewerFeatures(
  container: Pick<AppContainer, 'resolve'>,
  scope: MessageScope,
): Promise<string[] | undefined> {
  try {
    const rbac = container.resolve<RbacService>('rbacService')
    if (scope.organizationId === null && typeof rbac?.loadAcl === 'function') {
      const acl = await rbac.loadAcl(scope.userId, {
        tenantId: scope.tenantId,
        organizationId: null,
        tenantWide: true,
      })
      if (acl.isSuperAdmin) return filterGrantsByEnabledModules(['*'])
      const hasTenantWideScope = acl.organizations === null || acl.organizations.includes('__all__')
      if (!hasTenantWideScope) return []
      return filterGrantsByEnabledModules(acl.features)
    }
    return await rbac?.getGrantedFeatures?.(scope.userId, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
    })
  } catch {
    return undefined
  }
}

export type MessageObjectPresentationResult = {
  visible: boolean
  snapshot: Record<string, unknown> | null
  preview: ObjectPreviewData | null
}

export async function resolveMessageObjectPresentationWithVisibility(
  item: MessageObject,
  scope: MessageScope,
  container: Pick<AppContainer, 'resolve'>,
  grantedFeatures: readonly string[] | undefined,
  options: { loadPreview: boolean; allowRecordAuthorization: boolean },
): Promise<MessageObjectPresentationResult> {
  const hidden: MessageObjectPresentationResult = { visible: false, snapshot: null, preview: null }
  if (!grantedFeatures) return hidden

  const objectType = getMessageObjectType(item.entityModule, item.entityType)
  if (!objectType) return hidden
  const required = objectType.previewRequiredFeatures ?? []
  if (required.length === 0 && !objectType.loadAuthorizedPreview) return hidden
  if (!authorizeFeatures(required, { grantedFeatures })) return hidden

  const previewScope = { tenantId: scope.tenantId, organizationId: scope.organizationId }
  let preview: ObjectPreviewData | null = null
  try {
    if (objectType.loadAuthorizedPreview) {
      if (!options.allowRecordAuthorization) return hidden
      preview = await objectType.loadAuthorizedPreview(item.entityId, {
        ...previewScope,
        userId: scope.userId,
        grantedFeatures,
        container,
      })
      if (!preview) return hidden
    } else if (options.loadPreview && objectType.loadPreview) {
      preview = await objectType.loadPreview(item.entityId, { ...previewScope, grantedFeatures })
    }
  } catch (error) {
    logger.error('Failed to load preview', { entityModule: item.entityModule, entityType: item.entityType, entityId: item.entityId, err: error })
    reportTelemetryError(error, { module: 'messages', code: 'messages.object_preview_failed' })
    if (objectType.loadAuthorizedPreview) return hidden
  }
  return {
    visible: true,
    snapshot: item.entitySnapshot ?? null,
    preview: options.loadPreview ? preview : null,
  }
}

export async function resolveMessageObjectPresentation(
  item: MessageObject,
  scope: MessageScope,
  container: Pick<AppContainer, 'resolve'>,
  grantedFeatures: readonly string[] | undefined,
  options: { loadPreview: boolean; allowRecordAuthorization: boolean },
): Promise<{ snapshot: Record<string, unknown> | null; preview: ObjectPreviewData | null }> {
  const { snapshot, preview } = await resolveMessageObjectPresentationWithVisibility(
    item,
    scope,
    container,
    grantedFeatures,
    options,
  )
  return { snapshot, preview }
}
