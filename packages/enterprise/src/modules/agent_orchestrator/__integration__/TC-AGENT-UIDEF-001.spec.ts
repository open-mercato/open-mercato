import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  AGENT_RUN_FEATURE,
  createScopedAgentUser,
  deleteScopedAgentUser,
  type ScopedAgentUser,
} from './helpers/agentAccessFixtures'

/**
 * TC-AGENT-UIDEF-001: UI-defined agent definitions API lifecycle, optimistic
 * locking, concurrent races, fail-closed anti-escalation, and redaction.
 * Source: .ai/specs/enterprise/agent-orchestrator/2026-12-24-ui-defined-agents.md (Phase 2).
 *
 * Self-contained: generates unique slugs per test and cleans up all created
 * definitions and users in `finally`.
 */

const BASE_PATH = '/api/agent_orchestrator/agent-definitions'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const VIEW_FEATURE = 'agent_orchestrator.agents.view'
const AUTHOR_FEATURE = 'agent_orchestrator.agents.author'

const VALID_RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
  },
  required: ['summary'],
  additionalProperties: false,
}

function uniqueSlug(prefix: string): string {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  return `${prefix}_${suffix}`.toLowerCase().slice(0, 50)
}

async function cleanupAgentDefinition(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  agentId: string,
): Promise<void> {
  try {
    const getRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    if (getRes.status() !== 200) return
    const detail = await readJsonSafe<{
      published?: { updatedAt?: string } | null
      draft?: { updatedAt?: string } | null
      latestArchived?: { updatedAt?: string } | null
    }>(getRes)

    if (detail?.published?.updatedAt) {
      await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/archive`, {
        token,
        headers: { [LOCK_HEADER]: detail.published.updatedAt },
        data: { includeDraft: true },
      })
    } else if (detail?.draft?.updatedAt) {
      await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token,
        headers: { [LOCK_HEADER]: detail.draft.updatedAt },
      })
    }

    const afterArchiveRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
    if (afterArchiveRes.status() === 200) {
      const afterArchive = await readJsonSafe<{
        latestArchived?: { updatedAt?: string } | null
      }>(afterArchiveRes)
      if (afterArchive?.latestArchived?.updatedAt) {
        await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token,
          headers: { [LOCK_HEADER]: afterArchive.latestArchived.updatedAt },
        })
      }
    }
  } catch {
    // Best-effort teardown
  }
}

test.describe('TC-AGENT-UIDEF-001: UI-defined agent definitions API', () => {
  test('full lifecycle, optimistic locking (428/409), concurrent PUT/PUT & PUT/publish races, and live /agents visibility', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const slug = uniqueSlug('uidef_lc')
    const agentId = `custom.${slug}`

    try {
      // 1. Create Draft v1
      const createRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug,
          label: 'Lifecycle Test Agent',
          description: 'Integration test agent',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'SECRET_INSTRUCTIONS_V1: Analyze the input.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          sampleInput: { secretSample: 'SAMPLE_V1' },
        },
      })
      expect(createRes.status(), await createRes.text()).toBe(201)
      const created = await readJsonSafe<{ item: { version: number; lifecycle: string; updatedAt: string } }>(createRes)
      expect(created?.item.version).toBe(1)
      expect(created?.item.lifecycle).toBe('draft')
      const v1UpdatedAt = created!.item.updatedAt

      // Duplicate POST -> 409 agent_definition_slug_exists
      const dupRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug,
          label: 'Duplicate',
          description: 'dup',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'dup',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
        },
      })
      expect(dupRes.status()).toBe(409)
      expect((await readJsonSafe<{ code?: string }>(dupRes))?.code).toBe('agent_definition_slug_exists')

      // Missing lock header on PUT -> 428 agent_definition_version_required
      const missingLockRes = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
        data: {
          label: 'No Lock',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'No lock.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
        },
      })
      expect(missingLockRes.status()).toBe(428)
      expect((await readJsonSafe<{ code?: string }>(missingLockRes))?.code).toBe('agent_definition_version_required')

      // Concurrent PUT / PUT race against the same timestamp -> exactly one 200 and one 409 (no lost update)
      const [raceA, raceB] = await Promise.all([
        apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: v1UpdatedAt },
          data: {
            label: 'Race A',
            description: 'desc A',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Race A instructions',
            tools: [],
            skills: [],
            outcomeSchema: VALID_RESEARCH_SCHEMA,
          },
        }),
        apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: v1UpdatedAt },
          data: {
            label: 'Race B',
            description: 'desc B',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Race B instructions',
            tools: [],
            skills: [],
            outcomeSchema: VALID_RESEARCH_SCHEMA,
          },
        }),
      ])
      const raceStatuses = [raceA.status(), raceB.status()].sort((a, b) => a - b)
      expect(raceStatuses).toEqual([200, 409])
      const winnerRes = raceA.status() === 200 ? raceA : raceB
      const winnerBody = await readJsonSafe<{ item: { updatedAt: string } }>(winnerRes)
      const draftUpdatedAt = winnerBody!.item.updatedAt

      // Concurrent PUT vs publish race -> publish promotes draft; PUT must not mutate published row
      const [pubRace, putRace] = await Promise.all([
        apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/publish`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: draftUpdatedAt },
        }),
        apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: draftUpdatedAt },
          data: {
            label: 'Stale PUT during publish',
            description: 'desc',
            agentType: 'researcher',
            resultKind: 'research',
            instructions: 'Stale PUT',
            tools: [],
            skills: [],
            outcomeSchema: VALID_RESEARCH_SCHEMA,
          },
        }),
      ])
      expect([pubRace.status(), putRace.status()].sort((a, b) => a - b)).toEqual([200, 409])

      // Ensure v1 is published before continuing (if PUT won the race, publish the winner now)
      if (pubRace.status() !== 200) {
        const afterPut = await readJsonSafe<{ item: { updatedAt: string } }>(putRace)
        const pubRes = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/publish`, {
          token: adminToken,
          headers: { [LOCK_HEADER]: afterPut!.item.updatedAt },
        })
        expect(pubRes.status()).toBe(200)
      }

      // Published UI agent is immediately reflected in GET /api/agent_orchestrator/agents without sampleInput
      const listRes = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', { token: adminToken })
      expect(listRes.status()).toBe(200)
      const listBody = await readJsonSafe<{ items: Array<Record<string, unknown>> }>(listRes)
      const found = listBody?.items.find((item) => item.id === agentId)
      expect(found, 'Published UI agent should appear in GET /agents').toBeTruthy()
      expect(found?.source).toBe('ui')
      expect(found?.version).toBe(1)
      expect('sampleInput' in (found ?? {})).toBe(false)

      // Fetch current published updatedAt
      const detailRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
      })
      const detail = await readJsonSafe<{ published: { updatedAt: string } }>(detailRes)
      const pubUpdatedAt = detail!.published.updatedAt

      // DELETE published_only -> 409 agent_definition_published_cannot_delete
      const delPubRes = await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: pubUpdatedAt },
      })
      expect(delPubRes.status()).toBe(409)
      expect((await readJsonSafe<{ code?: string }>(delPubRes))?.code).toBe('agent_definition_published_cannot_delete')

      // PUT on published_only auto-creates Draft v2
      const autoDraftRes = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: pubUpdatedAt },
        data: {
          label: 'Lifecycle Test Agent v2',
          description: 'v2 draft',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'SECRET_INSTRUCTIONS_V2',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
        },
      })
      expect(autoDraftRes.status()).toBe(200)
      const autoDraft = await readJsonSafe<{ item: { version: number; updatedAt: string }; autoCreated: boolean }>(
        autoDraftRes,
      )
      expect(autoDraft?.autoCreated).toBe(true)
      expect(autoDraft?.item.version).toBe(2)

      // Archive published + includeDraft: true -> immediately disappears from GET /agents
      const archiveRes = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/archive`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: pubUpdatedAt },
        data: { includeDraft: true },
      })
      expect(archiveRes.status()).toBe(200)
      const listAfterArchiveRes = await apiRequest(request, 'GET', '/api/agent_orchestrator/agents', { token: adminToken })
      const listAfterArchive = await readJsonSafe<{ items: Array<{ id?: string }> }>(listAfterArchiveRes)
      expect(listAfterArchive?.items.some((i) => i.id === agentId)).toBe(false)
    } finally {
      await cleanupAgentDefinition(request, adminToken, agentId)
    }
  })

  test('enforces validation boundaries, proposal envelope, ACL anti-escalation, and non-author redaction', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    let viewer: ScopedAgentUser | null = null
    let limitedAuthor: ScopedAgentUser | null = null
    const slug = uniqueSlug('uidef_sec')
    const agentId = `custom.${slug}`

    try {
      // 58-char slug rejected with 422
      const slug58 = `a${'b'.repeat(57)}`
      const badSlugRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug: slug58,
          label: 'Too Long',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
        },
      })
      expect(badSlugRes.status()).toBe(422)

      // defaultModel without defaultProvider -> 422 agent_definition_model_requires_provider
      const badModelPairRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug: uniqueSlug('uidef_mp'),
          label: 'Model Without Provider',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          defaultProvider: null,
          defaultModel: 'gpt-4o-mini',
        },
      })
      expect(badModelPairRes.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(badModelPairRes))?.code).toBe(
        'agent_definition_model_requires_provider',
      )

      // Unknown requiredFeature -> 422 agent_definition_unknown_feature
      const badFeatureRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug: uniqueSlug('uidef_feat'),
          label: 'Unknown Feature',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          requiredFeatures: ['nonexistent.feature.flag'],
        },
      })
      expect(badFeatureRes.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(badFeatureRes))?.code).toBe('agent_definition_unknown_feature')

      // Invalid proposal envelope -> 422 agent_definition_invalid_proposal_envelope
      const badEnvelopeRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug: uniqueSlug('uidef_env'),
          label: 'Bad Proposal Envelope',
          description: 'desc',
          agentType: 'action',
          resultKind: 'proposal',
          instructions: 'Propose.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
        },
      })
      expect(badEnvelopeRes.status()).toBe(422)
      expect((await readJsonSafe<{ code?: string }>(badEnvelopeRes))?.code).toBe(
        'agent_definition_invalid_proposal_envelope',
      )

      // Create & publish a UI agent with secret instructions + sampleInput
      const createRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: {
          slug,
          label: 'Redaction Test Agent',
          description: 'Tests redaction',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'TOP_SECRET_PROMPT_XYZ',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          sampleInput: { secretField: 'TOP_SECRET_SAMPLE_XYZ' },
        },
      })
      expect(createRes.status()).toBe(201)
      const created = await readJsonSafe<{ item: { updatedAt: string } }>(createRes)
      const pubRes = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/publish`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: created!.item.updatedAt },
      })
      expect(pubRes.status()).toBe(200)

      // Non-author viewer sees redacted instructions & no sampleInput on GET /agents/:id
      viewer = await createScopedAgentUser(request, adminToken, {
        label: 'uidef-viewer',
        features: [VIEW_FEATURE, AGENT_RUN_FEATURE],
      })
      const viewerDetailRes = await apiRequest(
        request,
        'GET',
        `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}`,
        { token: viewer.token },
      )
      expect(viewerDetailRes.status()).toBe(200)
      const viewerDetail = await readJsonSafe<Record<string, unknown>>(viewerDetailRes)
      expect(viewerDetail?.instructions).toBe('')
      expect(viewerDetail?.instructionsRedacted).toBe(true)
      expect('sampleInput' in (viewerDetail ?? {})).toBe(false)

      // Non-author trying draft run -> 403 agent_definition_draft_not_allowed
      const draftRunRes = await apiRequest(
        request,
        'POST',
        `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}/run`,
        {
          token: viewer.token,
          data: { input: {}, lifecycle: 'draft' },
        },
      )
      expect(draftRunRes.status()).toBe(403)
      expect((await readJsonSafe<{ code?: string }>(draftRunRes))?.code).toBe('agent_definition_draft_not_allowed')

      // Author without a feature cannot declare it in requiredFeatures -> 403 agent_definition_feature_acl_escalation
      limitedAuthor = await createScopedAgentUser(request, adminToken, {
        label: 'uidef-limited-author',
        features: [VIEW_FEATURE, AGENT_RUN_FEATURE, AUTHOR_FEATURE],
      })
      const featEscRes = await apiRequest(request, 'POST', BASE_PATH, {
        token: limitedAuthor.token,
        data: {
          slug: uniqueSlug('uidef_esc'),
          label: 'Escalation Test',
          description: 'desc',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'Run.',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          requiredFeatures: ['agent_orchestrator.pricing.manage'],
        },
      })
      expect(featEscRes.status()).toBe(403)
      expect((await readJsonSafe<{ code?: string }>(featEscRes))?.code).toBe(
        'agent_definition_feature_acl_escalation',
      )
    } finally {
      await cleanupAgentDefinition(request, adminToken, agentId)
      await deleteScopedAgentUser(request, adminToken, viewer)
      await deleteScopedAgentUser(request, adminToken, limitedAuthor)
    }
  })
})
