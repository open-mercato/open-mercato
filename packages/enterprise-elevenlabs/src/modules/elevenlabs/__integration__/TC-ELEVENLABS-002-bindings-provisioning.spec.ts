import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildFakeAgent, configureElevenLabs, resetElevenLabs, startFakeElevenLabs } from './helpers/fakeElevenLabs'

type BindingItem = { id: string; key: string; name: string; updatedAt: string; provisionedTools: Record<string, string>; mirror?: { versionId?: string | null } | null }
type ListBody = { items?: BindingItem[] }
type DriftBody = { drift?: { status?: string; warnings?: string[] } }
type ProvisionBody = { ok?: boolean; dryRun?: boolean; diff?: { enableAuth?: boolean; webhook?: string; errors?: Array<{ code: string }> } }

/**
 * TC-ELEVENLABS-002 — binding CRUD with optimistic locking, refresh/drift and tool provisioning,
 * with ElevenLabs replaced by a local fake. Source: elevenlabs spec, Phase 2.
 */
test.describe('TC-ELEVENLABS-002: ElevenLabs bindings', () => {
  test('create, lock, refresh, provision, deprovision and delete a binding', async ({ request }) => {
    const apiKey = `xi_qa_${Date.now()}`
    const agentId = `agent_qa_${Date.now()}`
    const fake = await startFakeElevenLabs({ expectedApiKey: apiKey, agents: [buildFakeAgent(agentId, 'QA support agent')] })
    const token = await getAuthToken(request, 'admin')
    const key = `qa-${Date.now()}`
    let bindingId: string | null = null
    try {
      await configureElevenLabs(request, token, { apiKey, region: 'default', testApiBaseUrl: fake.baseUrl })

      const picker = await apiRequest(request, 'GET', '/api/elevenlabs/remote/agents?search=QA', { token })
      expect(picker.status()).toBe(200)
      const pickerBody = await readJsonSafe<{ items?: Array<{ agentId: string }> }>(picker)
      expect(pickerBody?.items?.map((item) => item.agentId)).toContain(agentId)

      const created = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
        token,
        data: { key, name: 'QA binding', remoteAgentId: agentId, maxDurationSeconds: 300 },
      })
      expect(created.status(), await created.text()).toBe(201)
      bindingId = (await readJsonSafe<{ id?: string }>(created))?.id ?? null
      expect(bindingId).toBeTruthy()

      const duplicate = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
        token,
        data: { key, name: 'Duplicate', remoteAgentId: agentId },
      })
      expect(duplicate.status(), 'binding keys are unique per organization').toBe(409)

      const tooLong = await apiRequest(request, 'POST', '/api/elevenlabs/bindings', {
        token,
        data: { key: `${key}-long`, name: 'Too long', remoteAgentId: agentId, maxDurationSeconds: 1800 },
      })
      expect(tooLong.status(), 'duration cannot exceed the remote agent limit').toBe(400)

      const detail = await apiRequest(request, 'GET', `/api/elevenlabs/bindings?id=${bindingId}`, { token })
      const item = (await readJsonSafe<ListBody>(detail))?.items?.[0]
      expect(item?.mirror?.versionId).toBe('v1')
      expect(item?.updatedAt).toBeTruthy()

      const updated = await apiRequest(request, 'PUT', '/api/elevenlabs/bindings', {
        token,
        data: { id: bindingId, name: 'QA binding renamed' },
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': item!.updatedAt },
      })
      expect(updated.status()).toBe(200)

      const stale = await apiRequest(request, 'PUT', '/api/elevenlabs/bindings', {
        token,
        data: { id: bindingId, name: 'Stale write' },
        headers: { 'x-om-ext-optimistic-lock-expected-updated-at': '2000-01-01T00:00:00.000Z' },
      })
      expect(stale.status(), 'a stale updatedAt must be rejected').toBe(409)

      const agent = fake.agents.get(agentId)!
      fake.agents.set(agentId, { ...agent, version_id: 'v2' })
      const drift = await apiRequest(request, 'GET', `/api/elevenlabs/bindings/${bindingId}/drift`, { token })
      expect((await readJsonSafe<DriftBody>(drift))?.drift?.status).toBe('drifted')
      const refreshed = await apiRequest(request, 'POST', `/api/elevenlabs/bindings/${bindingId}/refresh`, { token, data: {} })
      expect(refreshed.status()).toBe(200)
      expect((await readJsonSafe<DriftBody>(refreshed))?.drift?.status).toBe('in_sync')

      const status = await readJsonSafe<{ publicBaseUrl?: string | null }>(await apiRequest(request, 'GET', '/api/elevenlabs/status', { token }))
      const secret = await apiRequest(request, 'POST', '/api/elevenlabs/credentials/tool-secret', { token, data: {} })
      expect(secret.status()).toBe(200)

      const preview = await apiRequest(request, 'POST', `/api/elevenlabs/bindings/${bindingId}/provision-tools`, { token, data: { dryRun: true } })
      expect(preview.status()).toBe(200)
      const previewBody = await readJsonSafe<ProvisionBody>(preview)
      expect(previewBody?.dryRun).toBe(true)
      expect(previewBody?.diff?.enableAuth).toBe(true)
      expect(fake.requests.some((entry) => entry.method === 'PATCH'), 'dry run must not write remotely').toBe(false)

      if (status?.publicBaseUrl) {
        const provisioned = await apiRequest(request, 'POST', `/api/elevenlabs/bindings/${bindingId}/provision-tools`, { token, data: {} })
        expect(provisioned.status(), await provisioned.text()).toBe(200)
        const patch = fake.requests.find((entry) => entry.method === 'PATCH' && entry.path.endsWith(agentId))
        const patchBody = patch?.body as { platform_settings?: { auth?: { enable_auth?: boolean }; overrides?: { conversation_config_override?: { agent?: { first_message?: boolean } } }; workspace_overrides?: { webhooks?: { post_call_webhook_id?: string } } } }
        expect(patchBody?.platform_settings?.auth?.enable_auth).toBe(true)
        expect(patchBody?.platform_settings?.overrides?.conversation_config_override?.agent?.first_message).toBe(false)
        expect(patchBody?.platform_settings?.workspace_overrides?.webhooks?.post_call_webhook_id).toMatch(/^wh_qa_/)
        expect(fake.webhooks.size).toBe(1)

        const deprovisioned = await apiRequest(request, 'POST', `/api/elevenlabs/bindings/${bindingId}/deprovision-tools`, { token, data: {} })
        expect(deprovisioned.status()).toBe(200)
      } else {
        test.info().annotations.push({ type: 'skip-reason', description: 'No public base URL configured; live provisioning path not exercised.' })
      }

      const deleted = await apiRequest(request, 'DELETE', `/api/elevenlabs/bindings?id=${bindingId}`, { token })
      expect(deleted.status()).toBe(200)
      bindingId = null
    } finally {
      if (bindingId) {
        await apiRequest(request, 'POST', `/api/elevenlabs/bindings/${bindingId}/deprovision-tools`, { token, data: {} }).catch(() => undefined)
        await apiRequest(request, 'DELETE', `/api/elevenlabs/bindings?id=${bindingId}`, { token }).catch(() => undefined)
      }
      await resetElevenLabs(request, token)
      await fake.close()
    }
  })
})
