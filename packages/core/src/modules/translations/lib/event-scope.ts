import type { SubscriberContext } from '@open-mercato/events'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'

export type TranslationEventScope = {
  tenantId: string | null
  organizationId: string | null
}

export type RequireTranslationEventScopeOptions = {
  allowOmittedPayloadNullOrganization?: boolean
}

export function requireTranslationEventScope(
  payload: Partial<TranslationEventScope>,
  ctx: Pick<SubscriberContext, 'eventScope'>,
  options?: RequireTranslationEventScopeOptions,
): TranslationEventScope {
  const scope = ctx.eventScope
  if (
    !scope
    || hasDatabaseInferredTenant(ctx)
    || scope.allowAllTenants
    || scope.tenantId === undefined
    || scope.organizationId === undefined
    || payload.tenantId !== scope.tenantId
  ) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  const organizationMatches = payload.organizationId === scope.organizationId
    || (options?.allowOmittedPayloadNullOrganization === true
      && payload.organizationId === undefined
      && scope.organizationId === null)
  if (!organizationMatches) {
    throw new Error('[internal] Translation subscriber requires matching trusted tenant and organization scope')
  }
  return { tenantId: scope.tenantId, organizationId: scope.organizationId }
}
