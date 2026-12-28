import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'

type StatusBody = {
  ok?: boolean
  integrationEnabled?: boolean
  apiKeyConfigured?: boolean
  toolSecretConfigured?: boolean
  postCallWebhookSecretConfigured?: boolean
}

/**
 * TC-ELEVENLABS-001 — credentials, health check and secret handling against a fake ElevenLabs API.
 * Source: .ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md (Phase 2).
 */
test.describe('TC-ELEVENLABS-001: ElevenLabs credentials and health', () => {
  test('health check probes the agents list and secrets never leave the server', async ({ request }) => {
    const apiKey = `xi_qa_${Date.now()}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent('agent_qa_001', 'QA agent')] })
    const token = await getAuthToken(request, 'admin')
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', testApiBaseUrl: fake.baseUrl })

      const degraded = await apiRequest(request, 'POST', '/api/integrations/elevenlabs/health', { token })
      expect(degraded.ok(), 'health check should run').toBe(true)
      const degradedBody = await readJsonSafe<{ status?: string }>(degraded)
      expect(degradedBody?.status, 'missing tool and webhook secrets degrade health').toBe('degraded')
      const probe = fake.requests.find((entry) => entry.path === '/v1/convai/agents')
      expect(probe?.query.page_size).toBe('1')
      expect(probe?.apiKey).toBe(apiKey)

      const rotated = await apiRequest(request, 'POST', '/api/elevenlabs/credentials/tool-secret', { token, data: {} })
      expect(rotated.status()).toBe(200)
      const rotatedText = await rotated.text()
      expect(rotatedText, 'the generated tool secret is never returned').not.toContain('omts_')

      const status = await apiRequest(request, 'GET', '/api/elevenlabs/status', { token })
      expect(status.status()).toBe(200)
      const statusText = await status.text()
      expect(statusText).not.toContain(apiKey)
      const statusBody = JSON.parse(statusText) as StatusBody
      expect(statusBody).toMatchObject({ ok: true, integrationEnabled: true, apiKeyConfigured: true, toolSecretConfigured: true })
    } finally {
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })

  test('a rejected key reports an unhealthy integration', async ({ request }) => {
    const fake = await startFakeElevenLabs({ expectedApiKey: 'xi_qa_expected', agents: [] })
    const token = await getAuthToken(request, 'admin')
    try {
      await configureElevenLabs(request, token, { apiKey: 'xi_qa_wrong', region: 'default', testApiBaseUrl: fake.baseUrl })
      const health = await apiRequest(request, 'POST', '/api/integrations/elevenlabs/health', { token })
      const body = await readJsonSafe<{ status?: string }>(health)
      expect(body?.status).toBe('unhealthy')

      const agents = await apiRequest(request, 'GET', '/api/elevenlabs/remote/agents', { token })
      expect(agents.status(), 'remote auth failures map to 502').toBe(502)
      const agentsBody = await readJsonSafe<{ code?: string }>(agents)
      expect(agentsBody?.code).toBe('remote_unauthorized')
    } finally {
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })

  test('routes refuse callers without the ElevenLabs features', async ({ request }) => {
    const response = await request.get('/api/elevenlabs/bindings')
    expect([401, 403]).toContain(response.status())
  })
})
