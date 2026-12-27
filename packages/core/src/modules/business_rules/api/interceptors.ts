import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { recordEventCausation } from '@open-mercato/shared/lib/events/causation'
import {
  MAX_RULE_TRIGGER_DEPTH,
  verifyRuleTriggerChainHeaders,
} from '../lib/trigger-guard'

const logger = createLogger('business_rules').child({ component: 'trigger-interceptor' })

export const interceptors: ApiInterceptor[] = [
  {
    id: 'business_rules.trigger-depth-guard',
    targetRoute: '*',
    scope: 'request',
    methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    priority: 100,
    async before(request, context) {
      const tenantId = context.tenantId || null
      const organizationId = context.effectiveOrganizationId || context.organizationId || null
      if (!tenantId) return { ok: true }

      const verifiedChain = verifyRuleTriggerChainHeaders(request.headers, {
        tenantId,
        organizationId,
      })
      if (!verifiedChain) return { ok: true }

      if (verifiedChain.depth > MAX_RULE_TRIGGER_DEPTH) {
        const message = `Business rule trigger depth limit (${MAX_RULE_TRIGGER_DEPTH}) exceeded`
        logger.error(message, {
          depth: verifiedChain.depth,
          chain: verifiedChain.chain,
          url: request.url,
        })
        getTelemetryRuntime()?.reportError(new Error(message), {
          module: 'business_rules',
          code: 'business_rules.trigger_depth_exceeded',
          attributes: { depth: verifiedChain.depth },
        })
        return {
          ok: false,
          statusCode: 400,
          code: 'BUSINESS_RULE_TRIGGER_DEPTH_EXCEEDED',
          message,
        }
      }

      if (organizationId) recordEventCausation({ tenantId, organizationId, ...verifiedChain })
      return { ok: true }
    },
  },
]

export default interceptors
