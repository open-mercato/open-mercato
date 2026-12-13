import type { SubscriberContext } from '@open-mercato/events'

type TranslationEventScope = {
  tenantId: string | null
  organizationId: string | null
}

export function requireTranslationEventScope(
  payload: Partial<TranslationEventScope>,
  scope: SubscriberContext['eventScope'],
): TranslationEventScope {
  if (!scope || scope.allowAllTenants || scope.tenantId === undefined || scope.organizationId === undefined
    || payload.tenantId !== scope.tenantId || payload.organizationId !== scope.organizationId) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}
