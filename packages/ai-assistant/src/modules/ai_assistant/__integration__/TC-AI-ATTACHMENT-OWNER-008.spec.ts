import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { NextRequest } from 'next/server'
import { setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  OWNER_ACCESS_FEATURES,
  readAttachmentRowInDb,
  withAttachmentOwnerFixture,
  type AttachmentRowSnapshot,
} from '@open-mercato/core/helpers/integration/attachmentAccessFixtures'
import {
  deleteFakeLlmUsageInDb,
  startFakeLlmServer,
  withFakeLlmEnvironment,
  type FakeLlmServer,
} from './helpers/fakeLlmServer'

export const integrationMeta = { dependsOnModules: ['documents', 'catalog', 'workflows'] }

const CHAT_AGENT_ID = 'catalog.catalog_assistant'
const OBJECT_AGENT_ID = 'workflows.workflow_author'
const FILE_AGENT_ID = 'workflows.attachment_fixture'
const FAKE_ANSWER = 'om-fake-answer'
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
  buildRequest: (path: string, token: string, body: unknown) => NextRequest
}

async function loadRuntime(): Promise<Runtime> {
  const { installNextSubpathResolveHook } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')>('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')
  installNextSubpathResolveHook()
  const [{ bootstrapFromAppRoot }, nextServer, chat, runObject, registry] = await Promise.all([
    importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader'),
    importFromAppRuntime<typeof import('next/server.js')>('next/server.js'),
    importFromAppRuntime<typeof import('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/chat/route')>('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/chat/route'),
    importFromAppRuntime<typeof import('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/run-object/route')>('@open-mercato/ai-assistant/modules/ai_assistant/api/ai/run-object/route'),
    importFromAppRuntime<typeof import('../lib/agent-registry')>('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry'),
  ])
  await bootstrapFromAppRoot(resolveAppRoot())
  const origin = process.env.BASE_URL?.trim() || 'http://localhost:3000'
  return {
    chat: chat.POST,
    runObject: runObject.POST,
    registry,
    buildRequest: (path, token, body) => new nextServer.NextRequest(new URL(path, origin), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  }
}

/**
 * TC-AI-ATTACHMENT-OWNER-008: `POST /api/ai_assistant/ai/chat` and
 * `POST /api/ai_assistant/ai/run-object` run in-process against the app's
 * database with the model provider pointed at a local OpenAI-compatible fake
 * that records every request. Both routes require the caller's own chat uploads.
 * Mixing them with other files rejects the whole turn before model dispatch,
 * even for readable Documents or library rows. The workflow author does not
 * accept files, so an isolated object agent exercises its output schema with a
 * file-enabled policy. Every attachment row is unchanged.
 */
test('TC-AI-ATTACHMENT-OWNER-008: chat and run-object send only attachments the caller may read to the model', async ({ request }) => {
  test.setTimeout(180_000)
  const llm: FakeLlmServer = await startFakeLlmServer({ text: FAKE_ANSWER, object: () => WORKFLOW_DRAFT })
  try {
    await withAttachmentOwnerFixture(request, async (fixture) => {
      await setRoleAclFeatures(request, fixture.admin, {
        roleId: fixture.roleId,
        features: [
          ...OWNER_ACCESS_FEATURES, 'ai_assistant.view',
          'catalog.products.view', 'catalog.categories.view', 'workflows.definitions.create',
        ],
      })
      const label = (name: string) => `${fixture.prefix}-${name}`
      const allowed = await fixture.upload(fixture.visible, 'allowed')
      const hidden = await fixture.upload(fixture.hidden, 'hidden')
      const library = await fixture.upload(randomUUID(), 'library', { entityId: 'attachments:library' })
      const foreignDocumentSource = await fixture.upload(fixture.visible, 'foreign-document')
      const foreignLibrarySource = await fixture.upload(randomUUID(), 'foreign-library', { entityId: 'attachments:library' })
      const foreign = [
        await fixture.foreignCopy(foreignDocumentSource, 'organization', { recordId: fixture.visible }),
        await fixture.foreignCopy(foreignDocumentSource, 'tenant', { recordId: fixture.visible }),
        await fixture.foreignCopy(foreignLibrarySource, 'organization'),
        await fixture.foreignCopy(foreignLibrarySource, 'tenant'),
      ].map((row) => row.id)
      const uploadDraft = async (token: string, name: string) => ({
        token, name, id: await fixture.upload(randomUUID(), name, { entityId: 'ai-chat-draft', token }),
      })
      const recipient = await uploadDraft(await fixture.recipient.refreshToken(), 'recipient-draft')
      const unshared = await uploadDraft(await fixture.unshared.refreshToken(), 'unshared-draft')
      const nonChatFiles = [allowed, hidden, library, ...foreign]
      const tracked = [...nonChatFiles, foreignDocumentSource, foreignLibrarySource, recipient.id, unshared.id]
      const before = new Map<string, AttachmentRowSnapshot | null>()
      for (const id of tracked) before.set(id, await readAttachmentRowInDb(id))
      expect((await readAttachmentRowInDb(allowed))?.content, 'the uploaded text is extracted at upload').toBe(`${label('allowed')}-content`)

      const runtime = await loadRuntime()
      const messages = [{ id: randomUUID(), role: 'user' as const, content: 'Summarize the attached files.' }]
      const sentToModel = () => llm.requests.filter((entry) => entry.path.endsWith('/chat/completions')).map((entry) => entry.raw).join('\n')
      type Draft = Awaited<ReturnType<typeof uploadDraft>>
      const expectModelSaw = (own: Draft, other: Draft, surface: string) => {
        const everything = llm.requests.map((entry) => entry.raw).join('\n')
        expect(sentToModel(), `${surface}: the caller's upload reaches the model`).toContain(`${label(own.name)}-content`)
        for (const denied of ['allowed', 'hidden', 'library', 'foreign-document', 'foreign-library', other.name]) {
          expect(everything, `${surface}: ${denied} never reaches the model`).not.toContain(label(denied))
        }
        for (const id of [...nonChatFiles, other.id]) {
          expect(everything, `${surface}: denied id ${id} never reaches the model`).not.toContain(id)
        }
      }
      const runTurns = async (own: Draft, other: Draft) => {
        const { token } = own
        const chatPath = `/api/ai_assistant/ai/chat?agent=${CHAT_AGENT_ID}`
        const objectPath = '/api/ai_assistant/ai/run-object'
        llm.reset()
        for (const attachmentIds of [[own.id, other.id], [own.id, ...nonChatFiles]]) {
          const deniedChat = await runtime.chat(runtime.buildRequest(chatPath, token, { messages, attachmentIds }))
          const deniedObject = await runtime.runObject(runtime.buildRequest(objectPath, token, {
            agent: FILE_AGENT_ID, messages, attachmentIds,
          }))
          for (const denied of [deniedChat, deniedObject]) {
            expect(denied.status).toBe(403)
            expect(await denied.json()).toMatchObject({ code: 'attachment_access_denied' })
          }
          expect(llm.requests).toHaveLength(0)
        }

        const attachmentIds = [own.id]
        const unsupported = await runtime.runObject(runtime.buildRequest(objectPath, token, {
          agent: OBJECT_AGENT_ID, messages, attachmentIds,
        }))
        expect(unsupported.status).toBe(400)
        expect(await unsupported.json()).toMatchObject({ code: 'attachment_type_not_accepted' })
        expect(llm.requests).toHaveLength(0)

        const chat = await runtime.chat(runtime.buildRequest(chatPath, token, { messages, attachmentIds }))
        const stream = await chat.text()
        expect(chat.status, `chat answered: ${stream.slice(0, 500)}`).toBe(200)
        expect(stream, 'the streamed answer comes from the fake model').toContain(FAKE_ANSWER)
        expectModelSaw(own, other, 'chat')

        llm.reset()
        const object = await runtime.runObject(runtime.buildRequest(
          objectPath, token, { agent: FILE_AGENT_ID, messages, attachmentIds },
        ))
        const body = await object.json() as { object?: unknown; error?: string }
        expect(object.status, `run-object answered: ${JSON.stringify(body)}`).toBe(200)
        expect(body.object).toEqual(WORKFLOW_DRAFT)
        expectModelSaw(own, other, 'run-object')
      }

      try {
        await withFakeLlmEnvironment(llm, async () => {
          await runtime.registry.loadAgentRegistry()
          const workflow = runtime.registry.getAgent(OBJECT_AGENT_ID)
          expect(workflow?.executionMode).toBe('object')
          expect(await runtime.registry.registerRuntimeAiAgents([
            { ...workflow, id: FILE_AGENT_ID, acceptedMediaTypes: ['file'] },
          ])).toEqual([FILE_AGENT_ID])
          await runTurns(recipient, unshared)
          await runTurns(unshared, recipient)
        })
      } finally {
        runtime.registry.resetAgentRegistryForTests()
        await deleteFakeLlmUsageInDb()
      }
      for (const id of tracked) expect(await readAttachmentRowInDb(id), `row ${id} is unchanged`).toEqual(before.get(id))
    })
  } finally {
    await llm.close()
  }
})
