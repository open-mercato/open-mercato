import { targetsPortalPrincipal } from '../lib/mfa-principal'
import { notifyEnforcementPolicyChange } from './enforcement-deadline-notification'

export const metadata = {
  event: 'security.enforcement.updated',
  persistent: true,
  id: 'security:enforcement-updated-notification',
}

type EnforcementLifecyclePayload = {
  policyId: string
  audience?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function enforcementUpdatedNotificationSubscriber(
  payload: EnforcementLifecyclePayload,
  ctx: ResolverContext,
) {
  if (targetsPortalPrincipal(payload)) return
  await notifyEnforcementPolicyChange(payload, ctx)
}
