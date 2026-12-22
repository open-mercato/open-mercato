import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { createElevenLabsClient, isElevenLabsApiError, type ElevenLabsFetch } from './client'
import { parseElevenLabsCredentials } from './credentials'

export type ElevenLabsHealthResult = {
  status: 'healthy' | 'degraded' | 'unhealthy'
  message?: string
  details?: Record<string, unknown>
}

/**
 * Health check registered as `elevenLabsHealthCheck`. Probes `GET /v1/convai/agents?page_size=1`,
 * which is read-only and goes through the same auth path as every real call.
 */
export function createElevenLabsHealthCheck(deps: { fetchImpl?: ElevenLabsFetch } = {}) {
  return {
    async check(credentials: Record<string, unknown> | null, _scope?: IntegrationScope): Promise<ElevenLabsHealthResult> {
      const parsed = parseElevenLabsCredentials(credentials)
      if (!parsed.apiKey) {
        return { status: 'unhealthy', message: 'ElevenLabs API key is not configured.', details: { code: 'not_configured' } }
      }
      try {
        const client = createElevenLabsClient({ apiKey: parsed.apiKey, baseUrl: parsed.baseUrl, fetchImpl: deps.fetchImpl })
        const result = await client.listAgents({ pageSize: 1 })
        const missing: string[] = []
        if (!parsed.toolSecret) missing.push('toolSecret')
        if (!parsed.postCallWebhookSecret) missing.push('postCallWebhookSecret')
        return {
          status: missing.length ? 'degraded' : 'healthy',
          message: missing.length
            ? 'ElevenLabs workspace reachable; tool secret or post-call webhook secret not configured yet.'
            : 'ElevenLabs workspace reachable.',
          details: { region: parsed.region, agentsVisible: result.agents.length > 0, missingSecrets: missing },
        }
      } catch (error) {
        if (isElevenLabsApiError(error)) {
          return {
            status: 'unhealthy',
            message: error.code === 'unauthorized' ? 'ElevenLabs rejected the API key.' : `ElevenLabs check failed (${error.code}).`,
            details: { code: error.code, status: error.status, region: parsed.region },
          }
        }
        return { status: 'unhealthy', message: 'ElevenLabs check failed.', details: { code: 'unknown', region: parsed.region } }
      }
    },
  }
}
