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

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-22222222222a'
const ORG_B = '22222222-2222-4222-8222-22222222222b'
const USER_ID = '33333333-3333-4333-8333-333333333333'

type Row = Record<string, unknown>

function matchesValue(actual: unknown, condition: unknown): boolean {
  if (condition === null) return actual === null || actual === undefined
  if (condition instanceof Date) return actual instanceof Date && actual.getTime() === condition.getTime()
  if (typeof condition === 'object' && !Array.isArray(condition)) {
    return Object.entries(condition as Row).every(([operator, operand]) => {
      if (operator === '$in') return (operand as unknown[]).includes(actual)
      if (operator === '$ne') return operand === null ? actual !== null && actual !== undefined : actual !== operand
      if (operator === '$lt') return actual instanceof Date && actual < (operand as Date)
      throw new Error(`[internal] unsupported operator ${operator}`)
    })
  }
  return actual === condition
}

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') return (condition as Row[]).some((clause) => matchesWhere(row, clause))
    if (key === '$and') return (condition as Row[]).every((clause) => matchesWhere(row, clause))
    return matchesValue(row[key] ?? null, condition)
  })
}

function createInMemoryEm(tables: Map<unknown, Row[]>) {
  return {
    find: jest.fn(async (entity: unknown, where: Row) =>
      (tables.get(entity) ?? []).filter((row) => matchesWhere(row, where)),
    ),
    nativeDelete: jest.fn(async () => 1),
  }
}

function buildOrgRows(organizationId: string, suffix: string) {
  const conversationId = `conv-${suffix}`
  const runId = `66666666-6666-4666-8666-6666666666${suffix}`
  return {
    conversation: { id: `c-${suffix}`, tenantId: TENANT_ID, organizationId, conversationId, ownerUserId: USER_ID },
    message: { id: `m-${suffix}`, tenantId: TENANT_ID, organizationId, conversationId, createdByUserId: USER_ID, attachmentIds: [] },
    participant: { id: `p-${suffix}`, tenantId: TENANT_ID, organizationId, conversationId, userId: USER_ID },
    pendingAction: { id: `a-${suffix}`, tenantId: TENANT_ID, organizationId, conversationId, createdByUserId: USER_ID, attachmentIds: [] },
    usageEvent: { id: `u-${suffix}`, tenantId: TENANT_ID, organizationId, userId: USER_ID },
    moderationFlag: { id: `f-${suffix}`, tenantId: TENANT_ID, organizationId, userId: USER_ID },
    run: { id: runId, tenantId: TENANT_ID, organizationId, conversationId, userId: USER_ID },
    runStep: { id: `s-${suffix}`, tenantId: TENANT_ID, organizationId, runId },
    runToolCall: { id: `t-${suffix}`, tenantId: TENANT_ID, organizationId, runId },
  }
}

function seedTwoOrganizations() {
  const orgA = buildOrgRows(ORG_A, 'a1')
  const orgB = buildOrgRows(ORG_B, 'b1')
  const tables = new Map<unknown, Row[]>([
    [AiChatConversation, [orgA.conversation, orgB.conversation]],
    [AiChatMessage, [orgA.message, orgB.message]],
    [AiChatConversationParticipant, [orgA.participant, orgB.participant]],
    [AiPendingAction, [orgA.pendingAction, orgB.pendingAction]],
    [AiTokenUsageEvent, [orgA.usageEvent, orgB.usageEvent]],
    [AiModerationFlag, [orgA.moderationFlag, orgB.moderationFlag]],
    [AiAgentRun, [orgA.run, orgB.run]],
    [AiAgentRunStep, [orgA.runStep, orgB.runStep]],
    [AiAgentRunToolCall, [orgA.runToolCall, orgB.runToolCall]],
  ])
  return { tables, orgA, orgB }
}

describe('ai_assistant privacy organization scoping', () => {
  it('AC-1: export and erase of an auth:user stay inside the requested organization', async () => {
    const { tables, orgB } = seedTwoOrganizations()
    const em = createInMemoryEm(tables)
    const handler = createAiAssistantPrivacyHandler(em as never)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_A },
      subject: { kind: 'auth:user', id: USER_ID },
      lookup: {},
    }

    const exported = await handler.exportSubject!(request)
    const exportedIds = exported.sections.flatMap((section) => section.records.map((record) => record.id))
    const orgBIds = Object.values(orgB).map((row) => row.id)
    expect(exportedIds.filter((id) => orgBIds.includes(id as string))).toEqual([])

    const erased = await handler.eraseSubject!(request, { dryRun: true, mode: 'hard_delete' })
    expect(erased.deletedRefs?.filter((ref) => ref.organizationId === ORG_B)).toEqual([])
    expect(erased.deleted).toBe(9)
  })

  it('AC-2: retention prune with an organization scope keeps other organizations\' conversations', async () => {
    const expired = new Date('2025-01-01T00:00:00.000Z')
    const tables = new Map<unknown, Row[]>([
      [AiChatConversation, [
        { id: 'c-a', tenantId: TENANT_ID, organizationId: ORG_A, conversationId: 'conv-a', lastMessageAt: expired },
        { id: 'c-b', tenantId: TENANT_ID, organizationId: ORG_B, conversationId: 'conv-b', lastMessageAt: expired },
      ]],
    ])
    const em = createInMemoryEm(tables)
    const handler = createAiAssistantPrivacyHandler(em as never)

    await handler.pruneExpired!(
      { tenantId: TENANT_ID, organizationId: ORG_A },
      new Date('2025-06-01T00:00:00.000Z'),
      { dryRun: false, limit: 10 },
    )

    expect(em.nativeDelete).toHaveBeenCalledWith(AiChatConversation, { id: { $in: ['c-a'] } })
  })
})
