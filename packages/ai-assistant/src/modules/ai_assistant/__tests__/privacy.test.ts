import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
import {
  AiAgentRun,
  AiAgentRunStep,
  AiAgentRunToolCall,
  AiChatConversation,
  AiChatConversationParticipant,
  AiChatMessage,
  AiModerationFlag,
  AiPendingAction,
  AiTokenUsageEvent,
} from '../data/entities'
import { createAiAssistantPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const PERSON_ID = '44444444-4444-4444-8444-444444444444'
const ATT_ID = '55555555-5555-4555-8555-555555555555'

const upload = Object.assign(new Attachment(), {
  id: ATT_ID, entityId: 'ai-chat-draft', recordId: 'draft', tenantId: TENANT_ID, organizationId: ORG_ID,
  storageMetadata: { __openMercatoUpload: { principalId: USER_ID, tenantId: TENANT_ID, organizationId: ORG_ID } },
})

describe('ai_assistant privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('ai_assistant', privacy)
    expect(validated.dataClasses[0]?.id).toBe('ai_assistant.conversations')
    expect(validated.dataClasses[0]?.retentionSetting).toBe('ai_assistant.retention.conversationDays')
    expect(validated.dataClasses[0]?.capabilities).toEqual(['export', 'erase', 'retention'])
  })

  it('deletes all owned conversations, runs, messages, usage, flags and pending actions for auth:user', async () => {
    const conv = Object.assign(new AiChatConversation(), {
      id: '66666666-6666-4666-8666-666666666661',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-1',
      agentId: 'crm',
      ownerUserId: USER_ID,
    })
    const msg = Object.assign(new AiChatMessage(), {
      id: '66666666-6666-4666-8666-666666666662',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-1',
      role: 'user',
      content: 'Hello',
      attachmentIds: [ATT_ID],
      createdByUserId: USER_ID,
    })
    const part = Object.assign(new AiChatConversationParticipant(), {
      id: '66666666-6666-4666-8666-666666666663',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      conversationId: 'conv-1',
      userId: USER_ID,
    })
    const pending = Object.assign(new AiPendingAction(), {
      id: '66666666-6666-4666-8666-666666666664',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'crm',
      toolName: 'update_person',
      conversationId: 'conv-1',
      createdByUserId: USER_ID,
      status: 'confirmed',
    })
    const usage = Object.assign(new AiTokenUsageEvent(), {
      id: '66666666-6666-4666-8666-666666666665',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      agentId: 'crm',
      modelId: 'gpt-4o',
      inputTokens: 10,
      outputTokens: 20,
    })
    const flag = Object.assign(new AiModerationFlag(), {
      id: '66666666-6666-4666-8666-666666666666',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      agentId: 'crm',
      providerId: 'openai',
      modelId: 'omni',
      categories: {},
    })
    const run = Object.assign(new AiAgentRun(), {
      id: '66666666-6666-4666-8666-666666666667',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      agentId: 'crm',
      status: 'completed',
    })
    const step = Object.assign(new AiAgentRunStep(), {
      id: '66666666-6666-4666-8666-666666666668',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      runId: run.id,
      stepIndex: 0,
      modelId: 'gpt-4o',
      finishReason: 'stop',
    })
    const toolCall = Object.assign(new AiAgentRunToolCall(), {
      id: '66666666-6666-4666-8666-666666666669',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      runId: run.id,
      toolName: 'search',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Attachment) return [upload]
        if (entity === AiChatConversation) return [conv]
        if (entity === AiChatMessage) return [msg]
        if (entity === AiChatConversationParticipant) return [part]
        if (entity === AiPendingAction) return [pending]
        if (entity === AiTokenUsageEvent) return [usage]
        if (entity === AiModerationFlag) return [flag]
        if (entity === AiAgentRun) return [run]
        if (entity === AiAgentRunStep) return [step]
        if (entity === AiAgentRunToolCall) return [toolCall]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
    }

    const handler = createAiAssistantPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'auth:user', id: USER_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(result.deleted).toBe(9)
    expect(result.filesToDelete).toEqual([ATT_ID])
    expect(result.attachmentOwnerRefs).toEqual([
      {
        entityType: 'ai-chat-draft',
        recordId: 'draft',
        organizationId: ORG_ID,
      },
    ])
    expect(result.touched.some((ref) => ref.entityType === 'ai-chat-draft')).toBe(false)
    expect(result.deletedRefs?.some((ref) => ref.entityType === 'ai-chat-draft')).toBe(false)
    expect(em.nativeDelete).toHaveBeenCalledTimes(9)
    for (const call of em.nativeDelete.mock.calls as unknown[][]) {
      expect(call[1]).toMatchObject({ tenantId: TENANT_ID, organizationId: ORG_ID })
    }
  })

  it('keeps organization predicates on subject OR clauses and omits unrelated attachments from every operation', async () => {
    const scoped = { tenantId: TENANT_ID, organizationId: ORG_ID }
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        expect(where).toMatchObject(scoped)
        if (entity === AiChatConversation) return [{ ...scoped, id: USER_ID, conversationId: 'owned' }]
        if (entity === AiChatMessage) {
          expect(where.$or).toContainEqual({ organizationId: ORG_ID, conversationId: 'owned' })
          return [{ ...scoped, id: PERSON_ID, createdByUserId: USER_ID, attachmentIds: [ATT_ID] }]
        }
        if (entity === Attachment) return [{ ...upload, storageMetadata: null }]
        return []
      }),
    }
    const handler = createAiAssistantPrivacyHandler(em as never)
    const request = { scope: scoped, subject: { kind: 'auth:user' as const, id: USER_ID }, lookup: {} }
    expect((await handler.countSubject!(request)).files).toBe(0)
    expect((await handler.exportSubject!(request)).files).toBeUndefined()
    const dryRun = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(dryRun.filesToDelete).toEqual([])
    expect(dryRun.attachmentOwnerRefs).toEqual([])
    expect(dryRun.touched.some((ref) => ref.entityType === 'ai-chat-draft')).toBe(false)
  })

  it('deletes pending actions targeting a customers:person subject', async () => {
    const pending = Object.assign(new AiPendingAction(), {
      id: '77777777-7777-4777-8777-777777777771',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'crm',
      toolName: 'update_person',
      targetRecordId: PERSON_ID,
      status: 'pending',
    })
    const em = {
      find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
        if (entity === AiPendingAction && where.targetRecordId === PERSON_ID) return [pending]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
    }

    const handler = createAiAssistantPrivacyHandler(em as never)
    const result = await handler.eraseSubject!(
      {
        scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
        subject: { kind: 'customers:person', id: PERSON_ID },
        lookup: {},
      },
      { dryRun: false, mode: 'hard_delete' },
    )

    expect(result.deleted).toBe(1)
    expect(em.nativeDelete).toHaveBeenCalledWith(AiPendingAction, { tenantId: TENANT_ID, organizationId: ORG_ID, id: { $in: [pending.id] } })
  })

  it('pruneExpired skips conversations with pending actions and deletes expired ones with attachments', async () => {
    const oldAllowed = Object.assign(new AiChatConversation(), {
      id: '88888888-8888-4888-8888-888888888881',
      tenantId: TENANT_ID,
      conversationId: 'conv-old-ok',
      lastMessageAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const oldBlocked = Object.assign(new AiChatConversation(), {
      id: '88888888-8888-4888-8888-888888888882',
      tenantId: TENANT_ID,
      conversationId: 'conv-old-pending',
      lastMessageAt: new Date('2025-01-01T00:00:00.000Z'),
    })
    const msg = Object.assign(new AiChatMessage(), {
      id: '88888888-8888-4888-8888-888888888883',
      conversationId: 'conv-old-ok',
      organizationId: ORG_ID,
      createdByUserId: USER_ID,
      attachmentIds: [ATT_ID],
    })
    const part = Object.assign(new AiChatConversationParticipant(), {
      id: '88888888-8888-4888-8888-888888888884',
      conversationId: 'conv-old-ok',
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === Attachment) return [upload]
        if (entity === AiChatConversation) return [oldAllowed, oldBlocked]
        if (entity === AiPendingAction) return [{ conversationId: 'conv-old-pending' }]
        if (entity === AiChatMessage) return [msg]
        if (entity === AiChatConversationParticipant) return [part]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      transactional: jest.fn(async (run: (tx: unknown) => Promise<unknown>) => run(em)),
    }
    const deleteByIds = jest.fn(async () => undefined)
    const handler = createAiAssistantPrivacyHandler(em as never, { deleteByIds })

    const res = await handler.pruneExpired!(
      { tenantId: TENANT_ID },
      new Date('2025-06-01T00:00:00.000Z'),
      { dryRun: false, limit: 10 },
    )

    expect(res).toEqual({ deleted: 3, anonymized: 0, done: true })
    expect(em.nativeDelete).toHaveBeenCalledWith(AiChatConversation, { tenantId: TENANT_ID, id: { $in: [oldAllowed.id] } })
    expect(deleteByIds).toHaveBeenCalledWith({ tenantId: TENANT_ID }, [ATT_ID], {
      touchedRefs: [{ entityType: 'ai-chat-draft', recordId: 'draft', organizationId: ORG_ID }],
      requirePrimaryOwnerInTouchedRefs: true,
    })
  })
})
