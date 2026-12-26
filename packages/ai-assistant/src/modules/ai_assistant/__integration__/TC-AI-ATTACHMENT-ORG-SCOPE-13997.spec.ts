import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { NextRequest } from 'next/server'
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
  buildApiKeyRequest: (path: string, apiKeySecret: string, body: unknown) => NextRequest
}

async function loadRuntime(): Promise<Runtime> {
  const { installNextSubpathResolveHook } = await importFromAppRuntime<
    typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  >('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  installNextSubpathResolveHook()
  const [{ bootstrapFromAppRoot }, nextServer, chat, runObject] = await Promise.all([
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
  ])
  await bootstrapFromAppRoot(resolveAppRoot())
  const origin = process.env.BASE_URL?.trim() || 'http://localhost:3000'
  return {
    chat: chat.POST,
    runObject: runObject.POST,
    buildApiKeyRequest: (path, apiKeySecret, body) =>
      new nextServer.NextRequest(new URL(path, origin), {
        method: 'POST',
        headers: {
          Authorization: `ApiKey ${apiKeySecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      }),
  }
}

/**
 * TC-AI-ATTACHMENT-ORG-SCOPE-13997:
 * Verifies that an API key created without an organization (`organizationId: null`)
 * whose custom role is restricted to organization B:
 *   (a) cannot feed an organization A attachment to POST /api/ai_assistant/ai/chat
 *       or POST /api/ai_assistant/ai/run-object (attachment A is never sent to the model),
 *   (b) can still feed an authorized organization B attachment, and
 *   (c) an org-less API key with an unrestricted all-org role can still read both.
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
  const createdAttachments: Array<{ id: string; orgId: string }> = []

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
    createdAttachments.push({ id: attOrgA.id, orgId: orgAId })

    const attOrgB = await uploadAttachmentFixture(request, superadminToken, {
      entityId: 'attachments:library',
      recordId: randomUUID(),
      fileName: `org-b-allowed-${suffix}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(orgBAllowedMarker, 'utf8'),
      selectedOrgId: orgBId,
    })
    createdAttachments.push({ id: attOrgB.id, orgId: orgBId })

    const rowA = await readAttachmentRowInDb(attOrgA.id)
    const rowB = await readAttachmentRowInDb(attOrgB.id)
    expect(rowA?.organization_id, 'org A attachment belongs to org A').toBe(orgAId)
    expect(rowB?.organization_id, 'org B attachment belongs to org B').toBe(orgBId)
    expect(rowA?.content, 'org A text content extracted').toContain(orgASecretMarker)
    expect(rowB?.content, 'org B text content extracted').toContain(orgBAllowedMarker)

    const runtime = await loadRuntime()
    const messages = [{ id: randomUUID(), role: 'user' as const, content: 'Summarize attached files.' }]
    const attachmentIds = [attOrgA.id, attOrgB.id]
    const sentToModel = () =>
      llm.requests
        .filter((entry) => entry.path.endsWith('/chat/completions'))
        .map((entry) => entry.raw)
        .join('\n')

    try {
      await withFakeLlmEnvironment(llm, async () => {
        // (a) Org-less API key limited to org B -> chat must withhold org A attachment and allow org B attachment
        llm.reset()
        const restrictedChatRes = await runtime.chat(
          runtime.buildApiKeyRequest(
            `/api/ai_assistant/ai/chat?agent=${CHAT_AGENT_ID}`,
            restrictedKey.secret,
            { messages, attachmentIds },
          ),
        )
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

        // (a2) Same check on POST /api/ai_assistant/ai/run-object
        llm.reset()
        const restrictedObjRes = await runtime.runObject(
          runtime.buildApiKeyRequest('/api/ai_assistant/ai/run-object', restrictedKey.secret, {
            agent: OBJECT_AGENT_ID,
            messages,
            attachmentIds,
          }),
        )
        const restrictedObjBody = (await restrictedObjRes.json()) as { object?: unknown; error?: string }
        expect(restrictedObjRes.status, `restricted run-object response: ${JSON.stringify(restrictedObjBody)}`).toBe(
          200,
        )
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
        const unrestrictedChatRes = await runtime.chat(
          runtime.buildApiKeyRequest(
            `/api/ai_assistant/ai/chat?agent=${CHAT_AGENT_ID}`,
            unrestrictedKey.secret,
            { messages, attachmentIds },
          ),
        )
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
      await deleteFakeLlmUsageInDb()
    }
  } finally {
    await llm.close()
    for (const keyId of createdKeyIds) {
      await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
        token: superadminToken,
      }).catch(() => undefined)
    }
    for (const attachment of createdAttachments) {
      await apiRequest(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(attachment.id)}`, {
        token: superadminToken,
        headers: { Cookie: `om_selected_org=${attachment.orgId}` },
      }).catch(() => deleteAttachmentIfExists(request, superadminToken, attachment.id))
    }
    if (restrictedRoleId) await deleteRoleIfExists(request, superadminToken, restrictedRoleId)
    if (unrestrictedRoleId) await deleteRoleIfExists(request, superadminToken, unrestrictedRoleId)
    if (orgBId) await deleteOrganizationIfExists(request, superadminToken, orgBId)
  }
})
