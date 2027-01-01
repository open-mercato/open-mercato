import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { randomUUID } from 'node:crypto'
import { createFreshOrgActor, createMinimalRoleUser, createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { createOrganizationFixture, createRoleFixture, createUserFixture, deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { redoByLogId, undoByToken } from '@open-mercato/core/helpers/integration/undoHarness'
import { deleteAttachmentIfExists, uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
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

  test('round-trips attachment settings and enforces them on draft and published runs without an LLM call', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const slug = uniqueSlug('uidef_att')
    const agentId = `custom.${slug}`
    const agentPath = `${BASE_PATH}/${encodeURIComponent(agentId)}`
    const settings = { acceptedMediaTypes: ['pdf'], attachmentLimits: { maxCount: 1, maxPdfBytes: 1024 } }
    const fields = {
      label: 'Attachment Agent',
      description: 'Integration test agent',
      agentType: 'researcher',
      resultKind: 'research',
      instructions: 'Summarize the attached document.',
      tools: [],
      skills: [],
      outcomeSchema: VALID_RESEARCH_SCHEMA,
    }
    type Definition = { updatedAt: string; acceptedMediaTypes: string[] | null; attachmentLimits: Record<string, number> | null }
    let textAttachmentId: string | null = null

    const runWithFiles = async (attachmentIds: string[], lifecycle?: 'draft') => {
      const response = await apiRequest(request, 'POST', `/api/agent_orchestrator/agents/${encodeURIComponent(agentId)}/run`, {
        token: adminToken,
        data: {
          input: { __files: { attachments: attachmentIds.map((attachmentId) => ({ attachmentId })) } },
          ...(lifecycle ? { lifecycle } : {}),
        },
      })
      return { status: response.status(), code: (await readJsonSafe<{ code?: string }>(response))?.code }
    }
    const expectEnforced = async (lifecycle?: 'draft') => {
      expect(await runWithFiles([randomUUID(), randomUUID()], lifecycle)).toEqual({
        status: 422,
        code: 'agent_attachment_limit_exceeded',
      })
      expect(await runWithFiles([textAttachmentId!], lifecycle)).toEqual({
        status: 422,
        code: 'agent_attachment_not_accepted',
      })
      expect(await runWithFiles([randomUUID()], lifecycle)).toEqual({ status: 404, code: 'agent_attachment_not_found' })
    }

    try {
      const uploaded = await uploadAttachmentFixture(request, adminToken, {
        entityId: 'attachments:library',
        recordId: randomUUID(),
        fileName: 'note.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Plain text is not accepted by this agent.', 'utf8'),
      })
      textAttachmentId = uploaded.id

      const invalid = await apiRequest(request, 'POST', BASE_PATH, {
        token: adminToken,
        data: { ...fields, ...settings, slug, attachmentLimits: { maxCount: 0 } },
      })
      expect(invalid.status()).toBe(422)

      const createRes = await apiRequest(request, 'POST', BASE_PATH, { token: adminToken, data: { ...fields, ...settings, slug } })
      expect(createRes.status(), await createRes.text()).toBe(201)
      const draftDetail = await readJsonSafe<{ draft: Definition }>(await apiRequest(request, 'GET', agentPath, { token: adminToken }))
      expect(draftDetail?.draft).toMatchObject(settings)
      await expectEnforced('draft')

      const publishRes = await apiRequest(request, 'POST', `${agentPath}/publish`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: draftDetail!.draft.updatedAt },
      })
      expect(publishRes.status(), await publishRes.text()).toBe(200)
      const publishedDetail = await readJsonSafe<{ published: Definition }>(await apiRequest(request, 'GET', agentPath, { token: adminToken }))
      expect(publishedDetail?.published).toMatchObject(settings)
      await expectEnforced()

      const clearRes = await apiRequest(request, 'PUT', agentPath, {
        token: adminToken,
        headers: { [LOCK_HEADER]: publishedDetail!.published.updatedAt },
        data: { ...fields, acceptedMediaTypes: null, attachmentLimits: null },
      })
      expect(clearRes.status(), await clearRes.text()).toBe(200)
      const clearedDetail = await readJsonSafe<{ draft: Definition }>(await apiRequest(request, 'GET', agentPath, { token: adminToken }))
      expect(clearedDetail?.draft).toMatchObject({ acceptedMediaTypes: null, attachmentLimits: null })
      expect(await runWithFiles([randomUUID()], 'draft')).toEqual({ status: 422, code: 'agent_attachment_not_accepted' })
      expect(await runWithFiles([randomUUID(), randomUUID()], 'draft')).toEqual({ status: 422, code: 'agent_attachment_not_accepted' })
      expect(await runWithFiles([textAttachmentId], 'draft')).toEqual({ status: 422, code: 'agent_attachment_not_accepted' })
    } finally {
      await cleanupAgentDefinition(request, adminToken, agentId)
      await deleteAttachmentIfExists(request, adminToken, textAttachmentId)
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

      // Create, update nested sampleInput/instructions, & publish a UI agent with secret instructions + sampleInput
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
          sampleInput: {
            secret: 'SAMPLE_DOT_BEFORE_SECRET',
            from: 'SAMPLE_FROM_PRIVATE',
            to: 'SAMPLE_TO_PRIVATE',
            label: 'SAMPLE_LABEL_PRIVATE',
            nested: { label: 'SAMPLE_NESTED_PRIVATE' },
          },
        },
      })
      expect(createRes.status()).toBe(201)
      const created = await readJsonSafe<{ item: { updatedAt: string } }>(createRes)
      const updateRes = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: created!.item.updatedAt },
        data: {
          label: 'Redaction Test Agent Updated',
          description: 'Tests dotted change redaction',
          agentType: 'researcher',
          resultKind: 'research',
          instructions: 'TOP_SECRET_PROMPT_UPDATED_XYZ',
          tools: [],
          skills: [],
          outcomeSchema: VALID_RESEARCH_SCHEMA,
          sampleInput: {
            secret: 'SAMPLE_DOT_AFTER_SECRET',
            from: 'SAMPLE_FROM_PRIVATE',
            to: 'SAMPLE_TO_PRIVATE',
            label: 'SAMPLE_LABEL_PRIVATE',
            nested: { label: 'SAMPLE_NESTED_UPDATED_PRIVATE' },
          },
        },
      })
      expect(updateRes.status()).toBe(200)
      const updated = await readJsonSafe<{ item: { updatedAt: string } }>(updateRes)
      const pubRes = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/publish`, {
        token: adminToken,
        headers: { [LOCK_HEADER]: updated!.item.updatedAt },
      })
      expect(pubRes.status()).toBe(200)

      // Non-author viewer sees redacted instructions & no sampleInput on GET /agents/:id
      viewer = await createScopedAgentUser(request, adminToken, {
        label: 'uidef-viewer',
        features: [VIEW_FEATURE, AGENT_RUN_FEATURE, 'audit_logs.view_self', 'audit_logs.view_tenant'],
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

      const authorDetail = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token: adminToken })
      const authorBody = await readJsonSafe<{ published: { id: string } }>(authorDetail)
      const resourceId = authorBody!.published.id
      const auditQuery = new URLSearchParams({ resourceId, pageSize: '100' })
      const auditResponse = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${auditQuery}`, { token: viewer.token })
      expect(auditResponse.status()).toBe(200)
      const audit = await readJsonSafe<{
        items: Array<{
          commandId: string
          snapshotAfter: { sampleInput?: unknown } | null
          changes: Record<string, unknown> | null
        }>
      }>(auditResponse)
      const creation = audit?.items.find((item) => item.commandId === 'agent_orchestrator.agent_definition.create')
      expect(creation?.snapshotAfter?.sampleInput).toBe('[REDACTED]')
      const updateLog = audit?.items.find((item) => item.commandId === 'agent_orchestrator.agent_definition.update')
      expect(updateLog?.changes?.['sampleInput.secret']).toEqual({ from: '[REDACTED]', to: '[REDACTED]' })
      expect(updateLog?.changes?.['sampleInput.nested.label']).toEqual({ from: '[REDACTED]', to: '[REDACTED]' })
      expect(updateLog?.changes?.instructions).toEqual({ from: '[REDACTED]', to: '[REDACTED]' })
      const exportResponse = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions/export?resourceId=${resourceId}`, { token: viewer.token })
      expect(exportResponse.status()).toBe(200)
      const exported = await exportResponse.text()
      for (const marker of [
        'TOP_SECRET_PROMPT_XYZ',
        'TOP_SECRET_PROMPT_UPDATED_XYZ',
        'SAMPLE_DOT_BEFORE_SECRET',
        'SAMPLE_DOT_AFTER_SECRET',
        'SAMPLE_FROM_PRIVATE',
        'SAMPLE_TO_PRIVATE',
        'SAMPLE_LABEL_PRIVATE',
        'SAMPLE_NESTED_PRIVATE',
        'SAMPLE_NESTED_UPDATED_PRIVATE',
      ]) {
        expect(JSON.stringify(audit)).not.toContain(marker)
        expect(exported).not.toContain(marker)
      }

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


type DefinitionState = {
  id: string
  label: string
  version: number
  updatedAt: string
  lifecycle: string
}

function researchDefinition(slug: string, label = 'Scoped regression agent') {
  return {
    slug,
    label,
    description: 'Self-contained authoring regression',
    agentType: 'researcher',
    resultKind: 'research',
    instructions: 'Return a structured summary without external calls.',
    tools: [],
    skills: [],
    outcomeSchema: VALID_RESEARCH_SCHEMA,
  }
}

async function currentDraft(request: Parameters<typeof apiRequest>[0], token: string, agentId: string): Promise<DefinitionState> {
  const response = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ draft: DefinitionState }>(response)
  expect(body?.draft).toBeTruthy()
  return body!.draft
}

async function findAuditAction(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  resourceId: string,
  command: string,
  logId?: string,
): Promise<{ id: string; undoToken: string }> {
  const query = new URLSearchParams({ resourceId, pageSize: '100' })
  const response = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${query}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items: Array<{ id: string; commandId: string; undoToken: string | null }> }>(response)
  const action = body?.items.find((item) => item.commandId === command && item.undoToken && (!logId || item.id === logId))
  expect(action, `Expected undoable ${command} audit action`).toBeTruthy()
  return { id: action!.id, undoToken: action!.undoToken! }
}

test.describe('TC-AGENT-UIDEF-001: scoped authoring and durable replay regressions', () => {
  test('refuses authoring reads and writes across organizations/tenants and without the author feature', async ({ request }) => {
    const superadmin = await getAuthToken(request, 'superadmin')
    const owner = await createMinimalRoleUser(request, { label: 'uidef-owner', features: [VIEW_FEATURE, AUTHOR_FEATURE, AGENT_RUN_FEATURE] })
    const actors: Array<{ token: string; cleanup: () => Promise<void> }> = [owner]
    const slug = uniqueSlug('uidef_scope')
    const agentId = `custom.${slug}`
    let tenantId: string | null = null
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    try {
      const created = await apiRequest(request, 'POST', BASE_PATH, { token: owner.token, data: researchDefinition(slug) })
      expect(created.status()).toBe(201)
      const version = (await currentDraft(request, owner.token, agentId)).updatedAt
      const otherOrganization = await createFreshOrgActor(request, { label: 'uidef-other-org', features: [VIEW_FEATURE, AUTHOR_FEATURE, AGENT_RUN_FEATURE] })
      actors.push(otherOrganization)
      const deniedAuthor = await createMinimalRoleUser(request, { label: 'uidef-view-only', features: [VIEW_FEATURE] })
      actors.push(deniedAuthor)
      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', { token: superadmin, data: { name: `UIDEF ${randomUUID()}` } })
      expect(tenantResponse.status()).toBe(201)
      tenantId = (await readJsonSafe<{ id: string }>(tenantResponse))!.id
      organizationId = await createOrganizationFixture(request, superadmin, { name: `UIDEF organization ${randomUUID()}`, tenantId })
      roleId = await createRoleFixture(request, superadmin, { name: `uidef-${randomUUID()}`, tenantId })
      await setRoleAclFeatures(request, superadmin, { roleId, features: [VIEW_FEATURE, AUTHOR_FEATURE, AGENT_RUN_FEATURE], organizations: [organizationId] })
      const email = `uidef-${randomUUID()}@example.invalid`
      const password = `Qa-${randomUUID()}Aa1!`
      userId = await createUserFixture(request, superadmin, { email, password, organizationId, roles: [roleId] })
      const foreignTenantToken = await getAuthToken(request, email, password)
      for (const token of [otherOrganization.token, foreignTenantToken]) {
        const list = await apiRequest(request, 'GET', `${BASE_PATH}?search=${encodeURIComponent(slug)}`, { token })
        expect(list.status()).toBe(200)
        expect((await readJsonSafe<{ items: unknown[] }>(list))?.items).toEqual([])
        for (const [method, suffix, data] of [
          ['GET', '', undefined],
          ['PUT', '', researchDefinition(slug, 'Forbidden edit')],
          ['POST', '/publish', undefined],
          ['POST', '/archive', { includeDraft: true }],
          ['DELETE', '', undefined],
        ] as const) {
          const response = await apiRequest(request, method, `${BASE_PATH}/${encodeURIComponent(agentId)}${suffix}`, { token, headers: { [LOCK_HEADER]: version }, data })
          expect(response.status(), `${method} ${suffix} must not reach another scope`).toBe(404)
        }
      }
      for (const [method, suffix, data] of [
        ['GET', '', undefined],
        ['GET', `/${encodeURIComponent(agentId)}`, undefined],
        ['POST', '', researchDefinition(uniqueSlug('uidef_denied'))],
        ['PUT', `/${encodeURIComponent(agentId)}`, researchDefinition(slug)],
        ['POST', `/${encodeURIComponent(agentId)}/publish`, undefined],
        ['POST', `/${encodeURIComponent(agentId)}/archive`, { includeDraft: true }],
        ['DELETE', `/${encodeURIComponent(agentId)}`, undefined],
      ] as const) {
        const response = await apiRequest(request, method, `${BASE_PATH}${suffix}`, { token: deniedAuthor.token, headers: { [LOCK_HEADER]: version }, data })
        expect(response.status(), `${method} authoring requires agents.author`).toBe(403)
      }
      expect(await currentDraft(request, owner.token, agentId)).toMatchObject({ label: 'Scoped regression agent', updatedAt: version })
    } finally {
      await cleanupAgentDefinition(request, owner.token, agentId)
      await deleteUserIfExists(request, superadmin, userId)
      await deleteRoleIfExists(request, superadmin, roleId)
      await deleteOrganizationIfExists(request, superadmin, organizationId)
      if (tenantId) await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${tenantId}`, { token: superadmin })
      for (const actor of actors.reverse()) await actor.cleanup()
    }
  })

  test('preserves exact versions through real audit undo, redo, and chained undo', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const slug = uniqueSlug('uidef_replay')
    const agentId = `custom.${slug}`
    const createCommand = 'agent_orchestrator.agent_definition.create'
    const updateCommand = 'agent_orchestrator.agent_definition.update'
    try {
      const createdResponse = await apiRequest(request, 'POST', BASE_PATH, { token, data: researchDefinition(slug, 'Before edit') })
      expect(createdResponse.status()).toBe(201)
      const before = await currentDraft(request, token, agentId)
      const createAction = await findAuditAction(request, token, before.id, createCommand)
      const updatedResponse = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token, headers: { [LOCK_HEADER]: before.updatedAt }, data: researchDefinition(slug, 'After edit') })
      expect(updatedResponse.status()).toBe(200)
      const after = await currentDraft(request, token, agentId)
      const updateAction = await findAuditAction(request, token, before.id, updateCommand)
      expect((await undoByToken(request, token, updateAction.undoToken)).status()).toBe(200)
      expect(await currentDraft(request, token, agentId)).toEqual(before)
      expect((await undoByToken(request, token, createAction.undoToken)).status()).toBe(200)
      expect((await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })).status()).toBe(404)
      const redoCreate = await redoByLogId(request, token, createAction.id)
      expect(redoCreate.status(), await redoCreate.text()).toBe(200)
      expect(await currentDraft(request, token, agentId)).toEqual(before)
      const redoUpdate = await redoByLogId(request, token, updateAction.id)
      expect(redoUpdate.status(), await redoUpdate.text()).toBe(200)
      expect(await currentDraft(request, token, agentId)).toEqual(after)
      const redoneUpdateBody = await readJsonSafe<{ logId: string }>(redoUpdate)
      const redoneCreateBody = await readJsonSafe<{ logId: string }>(redoCreate)
      const currentUpdate = await findAuditAction(request, token, before.id, updateCommand, redoneUpdateBody?.logId)
      const currentCreate = await findAuditAction(request, token, before.id, createCommand, redoneCreateBody?.logId)
      expect((await undoByToken(request, token, currentUpdate.undoToken)).status()).toBe(200)
      expect(await currentDraft(request, token, agentId)).toEqual(before)
      expect((await undoByToken(request, token, currentCreate.undoToken)).status()).toBe(200)
      expect((await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, { token })).status()).toBe(404)
    } finally {
      await cleanupAgentDefinition(request, token, agentId)
    }
  })

  test('paginates logical agents independently of archived version history', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const prefix = uniqueSlug('uidef_pages')
    const agentIds: string[] = []
    try {
      for (let index = 0; index < 3; index += 1) {
        const slug = `${prefix}_${index}`
        const response = await apiRequest(request, 'POST', BASE_PATH, { token, data: researchDefinition(slug, `${prefix} agent ${index}`) })
        expect(response.status()).toBe(201)
        agentIds.push(`custom.${slug}`)
      }
      const firstId = agentIds[0]
      for (let version = 1; version <= 3; version += 1) {
        const draft = await currentDraft(request, token, firstId)
        const published = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(firstId)}/publish`, { token, headers: { [LOCK_HEADER]: draft.updatedAt } })
        expect(published.status()).toBe(200)
        if (version < 3) {
          const item = (await readJsonSafe<{ item: DefinitionState }>(published))!.item
          const response = await apiRequest(request, 'PUT', `${BASE_PATH}/${encodeURIComponent(firstId)}`, { token, headers: { [LOCK_HEADER]: item.updatedAt }, data: researchDefinition(`${prefix}_0`, `${prefix} agent 0`) })
          expect(response.status()).toBe(200)
        }
      }
      const seen = new Set<string>()
      for (let page = 1; page <= 3; page += 1) {
        const response = await apiRequest(request, 'GET', `${BASE_PATH}?search=${prefix}&pageSize=1&page=${page}`, { token })
        expect(response.status()).toBe(200)
        const body = await readJsonSafe<{ items: Array<{ agentId: string }>; total: number }>(response)
        expect(body?.total).toBe(3)
        expect(body?.items).toHaveLength(1)
        expect(seen.has(body!.items[0].agentId)).toBe(false)
        seen.add(body!.items[0].agentId)
      }
      expect([...seen].sort((left, right) => left.localeCompare(right))).toEqual([...agentIds].sort((left, right) => left.localeCompare(right)))
      const publishedList = await apiRequest(request, 'GET', `${BASE_PATH}?search=${prefix}&lifecycle=published&pageSize=1`, { token })
      const body = await readJsonSafe<{ items: Array<{ agentId: string; publishedVersion: number }>; total: number }>(publishedList)
      expect(body?.total).toBe(1)
      expect(body?.items[0]).toMatchObject({ agentId: firstId, publishedVersion: 3 })
    } finally {
      for (const agentId of agentIds.reverse()) await cleanupAgentDefinition(request, token, agentId)
    }
  })

  test('scopes authoring lifecycle to selected organization when non-superadmin selected org differs from home org', async ({ request }) => {
    const actor = await createMultiOrgAdmin(request, {
      features: [VIEW_FEATURE, AUTHOR_FEATURE, AGENT_RUN_FEATURE],
      label: 'uidef-multiorg',
    })
    const slug = uniqueSlug('uidef_multiorg')
    const agentId = `custom.${slug}`
    const otherOrgHeaders = { cookie: `om_selected_org=${actor.otherOrgId}` }
    const homeOrgHeaders = { cookie: `om_selected_org=${actor.homeOrgId}` }
    try {
      expect(actor.otherOrgId, 'createMultiOrgAdmin must provision a distinct otherOrgId').toBeTruthy()
      const created = await apiRequest(request, 'POST', BASE_PATH, {
        token: actor.token,
        headers: otherOrgHeaders,
        data: researchDefinition(slug, 'Selected org agent'),
      })
      test.skip(created.status() === 404, 'Enterprise agent_orchestrator authoring is disabled in this environment')
      expect(created.status(), await created.text()).toBe(201)
      const createdBody = await readJsonSafe<{ item: DefinitionState & { agentId: string } }>(created)
      expect(createdBody?.item.agentId).toBe(agentId)

      const published = await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/publish`, {
        token: actor.token,
        headers: { ...otherOrgHeaders, [LOCK_HEADER]: createdBody!.item.updatedAt },
      })
      expect(published.status(), await published.text()).toBe(200)

      const otherList = await apiRequest(request, 'GET', `${BASE_PATH}?search=${slug}`, {
        token: actor.token,
        headers: otherOrgHeaders,
      })
      expect(otherList.status()).toBe(200)
      expect((await readJsonSafe<{ items: Array<{ agentId: string }> }>(otherList))?.items.map((item) => item.agentId)).toContain(agentId)

      const homeDetail = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: actor.token,
        headers: homeOrgHeaders,
      })
      expect(homeDetail.status(), 'agent authored in selected otherOrgId must not leak into homeOrgId').toBe(404)
    } finally {
      const getRes = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
        token: actor.token,
        headers: otherOrgHeaders,
      })
      if (getRes.status() === 200) {
        const detail = await readJsonSafe<{ published?: { updatedAt?: string } | null; draft?: { updatedAt?: string } | null }>(getRes)
        if (detail?.published?.updatedAt) {
          await apiRequest(request, 'POST', `${BASE_PATH}/${encodeURIComponent(agentId)}/archive`, {
            token: actor.token,
            headers: { ...otherOrgHeaders, [LOCK_HEADER]: detail.published.updatedAt },
            data: { includeDraft: true },
          })
        } else if (detail?.draft?.updatedAt) {
          await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
            token: actor.token,
            headers: { ...otherOrgHeaders, [LOCK_HEADER]: detail.draft.updatedAt },
          })
        }
        const afterArchive = await apiRequest(request, 'GET', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
          token: actor.token,
          headers: otherOrgHeaders,
        })
        if (afterArchive.status() === 200) {
          const archivedBody = await readJsonSafe<{ latestArchived?: { updatedAt?: string } | null }>(afterArchive)
          if (archivedBody?.latestArchived?.updatedAt) {
            await apiRequest(request, 'DELETE', `${BASE_PATH}/${encodeURIComponent(agentId)}`, {
              token: actor.token,
              headers: { ...otherOrgHeaders, [LOCK_HEADER]: archivedBody.latestArchived.updatedAt },
            })
          }
        }
      }
      await actor.cleanup()
    }
  })
})
