import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { NextRequest } from 'next/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteAttachmentIfExists,
  uploadAttachmentFixture,
} from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { readAttachmentRowInDb } from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteFakeLlmUsageInDb,
  startFakeLlmServer,
  withFakeLlmEnvironment,
  type FakeLlmServer,
} from './helpers/fakeLlmServer'

export const integrationMeta = { dependsOnModules: ['catalog', 'workflows'] }

const CHAT_AGENT_ID = 'catalog.catalog_assistant'
const OBJECT_AGENT_ID = 'workflows.workflow_author'
const FILE_AGENT_ID = 'workflows.org_scope_attachment_fixture'
const FAKE_ANSWER = 'om-fake-answer-13997'
const ROLE_FEATURES = [
  'ai_assistant.view',
  'catalog.products.view',
  'catalog.categories.view',
  'workflows.definitions.create',
]
const WORKFLOW_DRAFT = {
  summary: 'Fake draft',
  steps: [
    { stepId: 'start', stepName: 'Start', stepType: 'START' },
    { stepId: 'end', stepName: 'End', stepType: 'END' },
  ],
  transitions: [{ transitionId: 'start-end', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
}

type RoutePost = (request: NextRequest) => Promise<Response>
type Runtime = {
  chat: RoutePost
  runObject: RoutePost
  registry: typeof import('../lib/agent-registry')
  agentRuntime: typeof import('../lib/agent-runtime')
  getAuthFromRequest: typeof import('@open-mercato/shared/lib/auth/server').getAuthFromRequest
  createRequestContainer: typeof import('@open-mercato/shared/lib/di/container').createRequestContainer
  buildApiKeyRequest: (path: string, key: { id: string; secret: string }, body: unknown) => Promise<NextRequest>
}

async function loadRuntime(): Promise<Runtime> {
  const { installNextSubpathResolveHook } = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  installNextSubpathResolveHook()
  const [{ bootstrapFromAppRoot }, nextServer, chat, runObject, registry, agentRuntime, auth, di] = await Promise.all([
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
      '@open-mercato/shared/lib/bootstrap/dynamicLoader',
    ),
    importFromAppRuntime<typeof import('next/server.js')>('next/server.js'),
    importFromAppRuntime<typeof import('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/chat/route')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/api/ai/chat/route',
    ),
    importFromAppRuntime<typeof import('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/run-object/route')>(
      '@open-mercato/ai-assistant/modules/ai_assistant/api/ai/run-object/route',
    ),
    importFromAppRuntime<typeof import('../lib/agent-registry')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry'),
    importFromAppRuntime<typeof import('../lib/agent-runtime')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'),
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/auth/server')>('@open-mercato/shared/lib/auth/server'),
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container'),
  ])
  await bootstrapFromAppRoot(resolveAppRoot())
  const origin = process.env.BASE_URL?.trim() || 'http://localhost:3000'
  return {
    chat: chat.POST,
    runObject: runObject.POST,
    registry,
    agentRuntime,
    getAuthFromRequest: auth.getAuthFromRequest,
    createRequestContainer: di.createRequestContainer,
    buildApiKeyRequest: async (path, key, body) => {
      const request = new nextServer.NextRequest(new URL(path, origin), {
        method: 'POST',
        headers: {
          Authorization: `ApiKey ${key.secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      const startedAt = Date.now()
      for (let attempt = 0; ; attempt += 1) {
        const resolution = await auth.resolveAuthFromRequestDetailed(request)
        if (resolution.status === 'authenticated' && resolution.auth) {
          expect(resolution.auth).toMatchObject({ isApiKey: true, keyId: key.id, orgId: null })
          auth.shareDispatcherAuthResolution(request, resolution)
          return request
        }
        const retryAfterMs = resolution.retryAfterMs
        const canRetryCapacity = resolution.status === 'error'
          && typeof retryAfterMs === 'number'
          && Number.isFinite(retryAfterMs)
          && retryAfterMs > 0
          && attempt < 4
          && Date.now() - startedAt + retryAfterMs <= 10_000
        if (!canRetryCapacity) {
          throw new Error(`[internal] Fixture API key did not authenticate (${resolution.status})`)
        }
        await new Promise((resolve) => setTimeout(resolve, retryAfterMs))
      }
    },
  }
}

/**
 * TC-AI-ATTACHMENT-ORG-SCOPE-13997:
 * The HTTP routes reject library rows because chat turns require the caller's
 * own chat uploads. The server-side agent runtime also handles library rows.
 * Exercise its real organization filtering with restricted and unrestricted
 * org-less keys, including both text and structured model requests.
 */
test('TC-AI-ATTACHMENT-ORG-SCOPE-13997: org-less API key cannot feed disallowed org attachment to AI chat or run-object', async ({
  request,
}) => {
  test.setTimeout(180_000)
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: orgAId } = getTokenContext(superadminToken)
  const suffix = randomUUID()
  const llm: FakeLlmServer = await startFakeLlmServer({
    text: FAKE_ANSWER,
    object: () => WORKFLOW_DRAFT,
  })

  let orgBId: string | null = null
  let restrictedRoleId: string | null = null
  let unrestrictedRoleId: string | null = null
  const createdKeyIds: string[] = []
  const createdAttachmentIds: string[] = []

  try {
    orgBId = await createOrganizationFixture(request, superadminToken, {
      name: `QA Org B 13997 ${suffix}`,
    })
    restrictedRoleId = await createRoleFixture(request, superadminToken, {
      name: `qa-13997-org-b-${suffix}`,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: restrictedRoleId,
      features: ROLE_FEATURES,
      organizations: [orgBId],
    })

    unrestrictedRoleId = await createRoleFixture(request, superadminToken, {
      name: `qa-13997-all-orgs-${suffix}`,
      tenantId,
    })
    await setRoleAclFeatures(request, superadminToken, {
      roleId: unrestrictedRoleId,
      features: ROLE_FEATURES,
      organizations: null,
    })

    const createOrglessApiKey = async (name: string, roleId: string): Promise<{ id: string; secret: string }> => {
      const res = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: superadminToken,
        data: {
          name,
          roles: [roleId],
          organizationId: null,
        },
      })
      const body = await readJsonSafe<{ id?: string; secret?: string; organizationId?: string | null; error?: string }>(res)
      expect(res.status(), `create org-less API key failed: ${JSON.stringify(body)}`).toBe(201)
      const id = expectId(body?.id, 'API key response should include id')
      expect(body?.organizationId ?? null, 'API key should have organizationId === null').toBeNull()
      expect(typeof body?.secret === 'string' && body.secret.length > 0).toBeTruthy()
      createdKeyIds.push(id)
      return { id, secret: body!.secret! }
    }

    const restrictedKey = await createOrglessApiKey(`qa-13997-restricted-${suffix}`, restrictedRoleId)
    const unrestrictedKey = await createOrglessApiKey(`qa-13997-unrestricted-${suffix}`, unrestrictedRoleId)

    const orgASecretMarker = `ORG_A_FORBIDDEN_SECRET_${suffix}`
    const orgBAllowedMarker = `ORG_B_ALLOWED_CONTENT_${suffix}`

    const attOrgA = await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `org-a-secret-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(orgASecretMarker, 'utf8'),
      selectedOrgId: orgAId,
    })
    createdAttachmentIds.push(attOrgA.id)

    const attOrgB = await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `org-b-allowed-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(orgBAllowedMarker, 'utf8'),
      selectedOrgId: orgBId,
    })
    createdAttachmentIds.push(attOrgB.id)

    const rowA = await readAttachmentRowInDb(attOrgA.id)
    const rowB = await readAttachmentRowInDb(attOrgB.id)
    expect(rowA?.organization_id, 'org A attachment belongs to org A').toBe(orgAId)
    expect(rowB?.organization_id, 'org B attachment belongs to org B').toBe(orgBId)
    expect(rowA?.content, 'org A text content extracted').toContain(orgASecretMarker)
    expect(rowB?.content, 'org B text content extracted').toContain(orgBAllowedMarker)

    const runtime = await loadRuntime()
    const prompt = 'Summarize attached files.'
    const messages = [{ id: randomUUID(), role: 'user' as const, content: prompt }]
    const modelMessages = [{ id: randomUUID(), role: 'user' as const, parts: [{ type: 'text' as const, text: prompt }] }]
    const attachmentIds = [attOrgA.id, attOrgB.id]
    const sentToModel = () =>
      llm.requests
        .filter((entry) => entry.path.endsWith('/chat/completions'))
        .map((entry) => entry.raw)
        .join('\n')

    const chatPath = `/api/ai_assistant/ai/chat?agent=${CHAT_AGENT_ID}`
    const objectPath = '/api/ai_assistant/ai/run-object'
    const container = await runtime.createRequestContainer()
    const keyContext = async (key: { id: string; secret: string }) => {
      const auth = await runtime.getAuthFromRequest(await runtime.buildApiKeyRequest(chatPath, key, { messages }))
      if (!auth?.isApiKey || auth.keyId !== key.id || auth.tenantId !== tenantId || auth.orgId !== null) {
        throw new Error('Expected the authenticated org-less fixture key')
      }
      const acl = await container.resolve<RbacService>('rbacService').loadAcl(auth.sub, { tenantId, organizationId: null })
      expect(acl.isSuperAdmin).toBe(false)
      return {
        tenantId, organizationId: null, userId: auth.sub, principalApiKeyId: auth.keyId,
        features: acl.features, isSuperAdmin: acl.isSuperAdmin,
      }
    }

    try {
      await withFakeLlmEnvironment(llm, async () => {
        await runtime.registry.loadAgentRegistry()
        const workflow = runtime.registry.getAgent(OBJECT_AGENT_ID)
        expect(workflow?.executionMode).toBe('object')
        expect(await runtime.registry.registerRuntimeAiAgents([
          { ...workflow, id: FILE_AGENT_ID, acceptedMediaTypes: ['file'] },
        ])).toEqual([FILE_AGENT_ID])

        await expect(runtime.buildApiKeyRequest(chatPath, {
          id: randomUUID(), secret: `invalid-fixture-key-${suffix}`,
        }, { messages, attachmentIds })).rejects.toThrow('Fixture API key did not authenticate (missing)')
        expect(llm.requests).toHaveLength(0)

        for (const key of [restrictedKey, unrestrictedKey]) {
          const deniedChat = await runtime.chat(await runtime.buildApiKeyRequest(chatPath, key, { messages, attachmentIds }))
          const deniedObject = await runtime.runObject(await runtime.buildApiKeyRequest(objectPath, key, {
            agent: FILE_AGENT_ID, messages, attachmentIds,
          }))
          for (const denied of [deniedChat, deniedObject]) {
            expect(denied.status).toBe(403)
            expect(await denied.json()).toMatchObject({ code: 'attachment_access_denied' })
          }
          expect(llm.requests).toHaveLength(0)
        }

        const restricted = await keyContext(restrictedKey)
        const unrestricted = await keyContext(unrestrictedKey)
        // A server-side agent given both files must still scope the batch to org B.
        llm.reset()
        const restrictedChatRes = await runtime.agentRuntime.runAiAgentText({
          agentId: CHAT_AGENT_ID, messages: modelMessages, attachmentIds, container, authContext: restricted,
        })
        const restrictedChatText = await restrictedChatRes.text()
        expect(restrictedChatRes.status, `restricted chat response: ${restrictedChatText.slice(0, 500)}`).toBe(200)
        expect(restrictedChatText).toContain(FAKE_ANSWER)

        const restrictedChatPrompt = sentToModel()
        expect(restrictedChatPrompt).not.toBe('')
        expect(restrictedChatPrompt, 'authorized org B attachment reaches the model').toContain(orgBAllowedMarker)
        expect(restrictedChatPrompt, 'disallowed org A attachment content must never reach the model').not.toContain(
          orgASecretMarker,
        )
        expect(restrictedChatPrompt, 'disallowed org A attachment filename must never reach the model').not.toContain(
          attOrgA.fileName,
        )
        expect(restrictedChatPrompt, 'disallowed org A attachment id must never reach the model').not.toContain(
          attOrgA.id,
        )

        // Exercise the same scope in object mode with a file-enabled agent.
        llm.reset()
        const restrictedObjBody = await runtime.agentRuntime.runAiAgentObject({
          agentId: FILE_AGENT_ID, input: modelMessages, attachmentIds, container, authContext: restricted,
        })
        if (restrictedObjBody.mode !== 'generate') throw new Error('Expected a structured workflow draft')
        expect(restrictedObjBody.object).toEqual(WORKFLOW_DRAFT)

        const restrictedObjPrompt = sentToModel()
        expect(restrictedObjPrompt).not.toBe('')
        expect(restrictedObjPrompt, 'run-object: authorized org B attachment reaches the model').toContain(
          orgBAllowedMarker,
        )
        expect(
          restrictedObjPrompt,
          'run-object: disallowed org A attachment content must never reach the model',
        ).not.toContain(orgASecretMarker)
        expect(
          restrictedObjPrompt,
          'run-object: disallowed org A attachment id must never reach the model',
        ).not.toContain(attOrgA.id)

        // (b) Control case: org-less API key with unrestricted all-org role still receives both attachments
        llm.reset()
        const unrestrictedChatRes = await runtime.agentRuntime.runAiAgentText({
          agentId: CHAT_AGENT_ID, messages: modelMessages, attachmentIds, container, authContext: unrestricted,
        })
        const unrestrictedChatText = await unrestrictedChatRes.text()
        expect(
          unrestrictedChatRes.status,
          `unrestricted chat response: ${unrestrictedChatText.slice(0, 500)}`,
        ).toBe(200)
        const unrestrictedPrompt = sentToModel()
        expect(unrestrictedPrompt, 'all-org key can read org A attachment').toContain(orgASecretMarker)
        expect(unrestrictedPrompt, 'all-org key can read org B attachment').toContain(orgBAllowedMarker)
      })
    } finally {
      runtime.registry.resetAgentRegistryForTests()
      await container.dispose()
      await deleteFakeLlmUsageInDb()
    }
  } finally {
    await llm.close()
    for (const keyId of createdKeyIds) {
      await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
        token: superadminToken,
      }).catch(() => undefined)
    }
    for (const attachmentId of createdAttachmentIds) {
      await deleteAttachmentIfExists(request, superadminToken, attachmentId)
    }
    if (restrictedRoleId) await deleteRoleIfExists(request, superadminToken, restrictedRoleId)
    if (unrestrictedRoleId) await deleteRoleIfExists(request, superadminToken, unrestrictedRoleId)
    if (orgBId) await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
