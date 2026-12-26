import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const POLICIES_PATH = '/api/ai_assistant/mcp-policies'
const CANDIDATES_PATH = '/api/elevenlabs/tool-candidates'
const STATUS_PATH = '/api/elevenlabs/status'

type ToolCandidateItem = {
  name: string
  isMutation: boolean
  mutationAllowed: boolean
  writeActive: boolean
  effectiveMutationMode: 'deny' | 'approval' | 'direct' | null
}

type ToolCandidatesPayload = {
  ok: boolean
  writesEnabled: boolean
  items: ToolCandidateItem[]
}

/**
 * TC-ELEVENLABS-009 — Per-tool MCP mutation modes govern ElevenLabs external-runtime
 * tool candidates and status without enabling global direct mode.
 */
test.describe('TC-ELEVENLABS-009: ElevenLabs per-tool write policy status', () => {
  test('reflects per-tool Direct override on tool-candidates and status, and clears immediately on revoke', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    try {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken })

      const beforeRes = await apiRequest(request, 'GET', CANDIDATES_PATH, { token: adminToken })
      expect(beforeRes.status()).toBe(200)
      const before = await readJsonSafe<ToolCandidatesPayload>(beforeRes)
      const eligibleWrite = before?.items.find((item) => item.isMutation && item.mutationAllowed)
      test.skip(!eligibleWrite, 'No external-runtime allowMutation tool registered in this environment')

      // Enable Direct only for that single tool
      const putDirect = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: { overrides: { [eligibleWrite!.name]: 'direct' } },
      })
      if (putDirect.status() === 400) {
        const errBody = await readJsonSafe<{ code?: string }>(putDirect)
        if (errBody?.code === 'exceeds_env_ceiling') {
          test.skip(true, 'Active server ceiling prevents per-tool direct overrides in this environment')
        }
      }
      expect(putDirect.status(), await putDirect.text()).toBe(200)

      const afterEnable = await readJsonSafe<ToolCandidatesPayload>(
        await apiRequest(request, 'GET', CANDIDATES_PATH, { token: adminToken }),
      )
      const enabledCandidate = afterEnable?.items.find((item) => item.name === eligibleWrite!.name)
      expect(enabledCandidate?.writeActive).toBe(true)
      expect(enabledCandidate?.effectiveMutationMode).toBe('direct')
      expect(afterEnable?.writesEnabled).toBe(true)

      const statusAfterEnable = await readJsonSafe<{ writesEnabled?: boolean }>(
        await apiRequest(request, 'GET', STATUS_PATH, { token: adminToken }),
      )
      expect(statusAfterEnable?.writesEnabled).toBe(true)

      // Revoke back to deny -> writeActive immediately turns false
      const putDeny = await apiRequest(request, 'PUT', POLICIES_PATH, {
        token: adminToken,
        data: { overrides: { [eligibleWrite!.name]: 'deny' } },
      })
      expect(putDeny.status(), await putDeny.text()).toBe(200)

      const afterRevoke = await readJsonSafe<ToolCandidatesPayload>(
        await apiRequest(request, 'GET', CANDIDATES_PATH, { token: adminToken }),
      )
      const revokedCandidate = afterRevoke?.items.find((item) => item.name === eligibleWrite!.name)
      expect(revokedCandidate?.writeActive).toBe(false)
      expect(revokedCandidate?.effectiveMutationMode).toBe('deny')

      const statusAfterRevoke = await readJsonSafe<{ writesEnabled?: boolean }>(
        await apiRequest(request, 'GET', STATUS_PATH, { token: adminToken }),
      )
      const anyRemainingActive = afterRevoke?.items.some((item) => item.writeActive) ?? false
      expect(statusAfterRevoke?.writesEnabled).toBe(anyRemainingActive)
    } finally {
      await apiRequest(request, 'DELETE', POLICIES_PATH, { token: adminToken }).catch(() => undefined)
    }
  })
})
