import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { hasRequiredFeatures } from '../lib/auth'
import {
  AI_AGENT_RUNS_VIEW_FEATURE,
  AI_AGENT_RUNS_VIEW_ALL_FEATURE,
  type AiAgentRunCallerResolution,
} from '../lib/agent-run-access'
import { getAiRequestAuth, getAiRequestContainer } from './request-scope'

/**
 * Authenticates the caller and checks `ai_assistant.runs.view`; `runs.view_all`
 * widens the scope to every run of the caller's tenant and organization.
 * Use the authenticated tenant and the authorized organization selection.
 */
export async function resolveAgentRunCaller(req: Request): Promise<AiAgentRunCallerResolution> {
  const auth = await getAiRequestAuth(req)
  if (!auth) return { kind: 'unauthorized' }
  const container = await getAiRequestContainer(req)
  const rbacService = container.resolve<RbacService>('rbacService')
  const acl = await rbacService.loadAcl(auth.sub, {
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
  })
  if (!hasRequiredFeatures([AI_AGENT_RUNS_VIEW_FEATURE], acl.features, acl.isSuperAdmin)) {
    return { kind: 'forbidden' }
  }
  if (!auth.tenantId) return { kind: 'missing-tenant' }
  return {
    kind: 'ok',
    container,
    ctx: {
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
      userId: auth.sub,
      canViewAll: hasRequiredFeatures([AI_AGENT_RUNS_VIEW_ALL_FEATURE], acl.features, acl.isSuperAdmin),
    },
  }
}
