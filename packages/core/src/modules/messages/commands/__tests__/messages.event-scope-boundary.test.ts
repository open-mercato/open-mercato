import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEventBus } from '@open-mercato/events/bus'
import processEvent from '@open-mercato/events/modules/events/workers/events.worker'
import type { EventBus } from '@open-mercato/events/types'
import { createQueue } from '@open-mercato/queue/factory'
import { setGlobalEventBus } from '@open-mercato/shared/modules/events'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Message, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { WorkflowDefinition, WorkflowEventTrigger } from '@open-mercato/core/modules/workflows/data/entities'
import workflowEventTrigger, { metadata as workflowTriggerMetadata } from '@open-mercato/core/modules/workflows/subscribers/event-trigger'

type RegisteredCommand = {
  id: string
  execute: (input: unknown, ctx: unknown) => Promise<unknown>
}

const mockRegisteredCommands = new Map<string, RegisteredCommand>()
const mockRegisterCommand = jest.fn((command: RegisteredCommand) => {
  mockRegisteredCommands.set(command.id, command)
})
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const startWorkflowMock = jest.fn()
const executeWorkflowMock = jest.fn(async () => {})
const scheduleBackgroundWorkflowMock = jest.fn(async () => {})

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: RegisteredCommand) => mockRegisterCommand(command),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/messages/lib/externalEmailBudget', () => ({
  assertExternalEmailBudget: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/core/modules/messages/lib/composeSenderDelegation', () => ({
  delegateComposeToSender: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/messages/lib/attachments', () => ({
  linkAttachmentsToMessage: jest.fn(),
  linkLibraryAttachmentsToMessage: jest.fn(),
  copyAttachmentsForForwardMessages: jest.fn(),
  deleteMessageAttachmentRows: jest.fn(),
  enqueueMessageAttachmentSectionCleanup: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/workflows/lib/workflow-executor', () => ({
  startWorkflow: (...args: unknown[]) => startWorkflowMock(...args),
  executeWorkflow: (...args: unknown[]) => executeWorkflowMock(...args),
}))

jest.mock('@open-mercato/core/modules/workflows/lib/background-execution', () => ({
  scheduleBackgroundWorkflow: (...args: unknown[]) => scheduleBackgroundWorkflowMock(...args),
}))

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_A_ID = '33333333-3333-4333-8333-333333333333'
const ORG_B_ID = '44444444-4444-4444-8444-444444444444'
const SENDER_ID = '55555555-5555-4555-8555-555555555555'
const RECIPIENT_ID = '66666666-6666-4666-8666-666666666666'
const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'

type EventJobPayload = Parameters<typeof processEvent>[0]['payload']

function buildWorkflowDefinitions() {
  return [
    {
      id: 'def-org-a',
      workflowId: 'wf-org-a-message-sent',
      version: 1,
      enabled: true,
      lifecycle: 'published',
      tenantId: TENANT_ID,
      organizationId: ORG_A_ID,
      deletedAt: null,
      definition: {
        triggers: [
          {
            triggerId: 'trig-org-a',
            name: 'Org A Message Sent',
            eventPattern: 'messages.message.sent',
            enabled: true,
            priority: 10,
            config: null,
          },
        ],
      },
    },
    {
      id: 'def-org-b',
      workflowId: 'wf-org-b-message-sent',
      version: 1,
      enabled: true,
      lifecycle: 'published',
      tenantId: TENANT_ID,
      organizationId: ORG_B_ID,
      deletedAt: null,
      definition: {
        triggers: [
          {
            triggerId: 'trig-org-b',
            name: 'Org B Message Sent',
            eventPattern: 'messages.message.sent',
            enabled: true,
            priority: 10,
            config: null,
          },
        ],
      },
    },
  ]
}

function createDraftMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: MESSAGE_ID,
    threadId: null,
    senderUserId: SENDER_ID,
    type: 'default',
    visibility: 'internal',
    externalEmail: null,
    subject: 'Boundary test draft',
    body: 'Boundary test body',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'draft',
    isDraft: true,
    sentAt: null,
    updatedAt: new Date('2026-12-20T10:00:00Z'),
    sendViaEmail: false,
    tenantId: TENANT_ID,
    organizationId: ORG_A_ID,
    deletedAt: null,
    ...overrides,
  } as Message
}

describe('messages producer -> event bus -> worker -> workflows trigger trusted scope boundary', () => {
  const origCwd = process.cwd()
  const origExternalWorker = process.env.OM_EVENTS_EXTERNAL_WORKER
  const origSingleDelivery = process.env.OM_EVENTS_SINGLE_DELIVERY
  const origQueueStrategy = process.env.QUEUE_STRATEGY
  let tmpDir: string

  beforeAll(() => {
    require('@open-mercato/core/modules/messages/commands/messages')
  })

  beforeEach(() => {
    jest.clearAllMocks()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-msg-scope-boundary-'))
    process.chdir(tmpDir)
    process.env.OM_EVENTS_EXTERNAL_WORKER = 'true'
    delete process.env.OM_EVENTS_SINGLE_DELIVERY
    delete process.env.QUEUE_STRATEGY
    startWorkflowMock.mockImplementation(async (_em: unknown, input: { workflowId: string }) => ({
      id: `instance-${input.workflowId}`,
    }))
  })

  afterEach(() => {
    setGlobalEventBus(null as unknown as EventBus)
    process.chdir(origCwd)
    if (origExternalWorker === undefined) delete process.env.OM_EVENTS_EXTERNAL_WORKER
    else process.env.OM_EVENTS_EXTERNAL_WORKER = origExternalWorker
    if (origSingleDelivery === undefined) delete process.env.OM_EVENTS_SINGLE_DELIVERY
    else process.env.OM_EVENTS_SINGLE_DELIVERY = origSingleDelivery
    if (origQueueStrategy === undefined) delete process.env.QUEUE_STRATEGY
    else process.env.QUEUE_STRATEGY = origQueueStrategy
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  function createBoundaryHarness(messageOverrides: Partial<Message> = {}) {
    const draft = createDraftMessage(messageOverrides)
    const definitions = buildWorkflowDefinitions()
    const recipients = [{ recipientUserId: RECIPIENT_ID, recipientType: 'to', deletedAt: null }]
    const emFork = {
      fork: () => emFork,
      flush: jest.fn(async () => {}),
      find: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
        if (entity === User) {
          const ids = (where?.id as { $in?: string[] } | undefined)?.$in ?? []
          return ids.map((id) => ({ id, tenantId: TENANT_ID }))
        }
        return []
      }),
      findOne: jest.fn(async (): Promise<Message | null> => null),
      nativeDelete: jest.fn(async () => {}),
      create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
      persist: jest.fn(),
      begin: jest.fn(async () => {}),
      commit: jest.fn(async () => {}),
      rollback: jest.fn(async () => {}),
    }

    findOneWithDecryptionMock.mockResolvedValue(draft)
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown, where: Record<string, unknown>) => {
      if (entityClass === MessageRecipient) return recipients
      if (entityClass === WorkflowDefinition) {
        return definitions.filter(
          (def) => def.tenantId === where.tenantId && def.organizationId === where.organizationId,
        )
      }
      if (entityClass === WorkflowEventTrigger) return []
      return []
    })

    let bus!: EventBus
    const resolve = <T = unknown>(name: string): T => {
      if (name === 'em') return emFork as unknown as T
      if (name === 'eventBus') return bus as unknown as T
      if (name === 'rbacService') return { userHasAllFeatures: jest.fn(async () => true) } as unknown as T
      throw new Error(`Unexpected dependency: ${name}`)
    }

    bus = createEventBus({ resolve, queueStrategy: 'local' })
    bus.registerModuleSubscribers([
      {
        id: workflowTriggerMetadata.id,
        event: workflowTriggerMetadata.event,
        persistent: workflowTriggerMetadata.persistent,
        handler: workflowEventTrigger,
      },
    ])
    setGlobalEventBus(bus)

    const command = mockRegisteredCommands.get('messages.messages.update_draft')
    expect(command).toBeTruthy()

    const ctx = {
      container: { resolve } as never,
      auth: { sub: SENDER_ID, tenantId: TENANT_ID } as never,
      organizationScope: null,
      selectedOrganizationId: draft.organizationId,
      organizationIds: draft.organizationId ? [draft.organizationId] : [],
    }

    return { command: command!, draft, bus, resolve, ctx }
  }

  it('delivers trusted tenant/org scope via persistent queue to matching org workflow and excludes other orgs', async () => {
    const { command, bus, resolve, ctx } = createBoundaryHarness({ organizationId: ORG_A_ID })
    const queue = createQueue<EventJobPayload>('events', 'local')
    try {
      await command.execute(
        {
          messageId: MESSAGE_ID,
          isDraft: false,
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
          userId: SENDER_ID,
        },
        ctx,
      )

      // Single-delivery skips persistent workflow trigger inline and queues it for the worker.
      expect(startWorkflowMock).not.toHaveBeenCalled()

      const result = await queue.process(
        (job, context) => processEvent(job, { ...context, resolve }),
        { limit: 5 },
      )
      expect(result).toMatchObject({ processed: 1, failed: 0 })
      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
      expect(startWorkflowMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          workflowId: 'wf-org-a-message-sent',
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
        }),
        expect.anything(),
      )
      expect(startWorkflowMock).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ workflowId: 'wf-org-b-message-sent' }),
        expect.anything(),
      )
    } finally {
      await queue.close()
    }
    expect(bus).toBeDefined()
  })

  it('delivers inline when single-delivery is disabled and skips duplicate worker replay', async () => {
    process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
    const { command, resolve, ctx } = createBoundaryHarness({ organizationId: ORG_A_ID })
    const queue = createQueue<EventJobPayload>('events', 'local')
    try {
      await command.execute(
        {
          messageId: MESSAGE_ID,
          isDraft: false,
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
          userId: SENDER_ID,
        },
        ctx,
      )

      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
      expect(startWorkflowMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          workflowId: 'wf-org-a-message-sent',
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
        }),
        expect.anything(),
      )

      // Worker draining the stamped job must be an idempotent no-op.
      const result = await queue.process(
        (job, context) => processEvent(job, { ...context, resolve }),
        { limit: 5 },
      )
      expect(result).toMatchObject({ processed: 1, failed: 0 })
      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
    } finally {
      await queue.close()
    }
  })

  it('preserves trusted scope and avoids replaying workflows on isolated persistent retry', async () => {
    const { command, bus, resolve, ctx } = createBoundaryHarness({ organizationId: ORG_A_ID })
    const siblingScopes: Array<{ tenantId?: string | null; organizationId?: string | null }> = []
    let siblingAttempts = 0
    bus.registerModuleSubscribers([
      {
        id: 'test:flaky-sibling',
        event: 'messages.message.sent',
        persistent: true,
        handler: async (_payload, subscriberCtx) => {
          siblingAttempts += 1
          siblingScopes.push({
            tenantId: subscriberCtx.tenantId,
            organizationId: subscriberCtx.organizationId,
          })
          if (siblingAttempts === 1) {
            throw new Error('transient sibling error')
          }
        },
      },
    ])

    const queue = createQueue<EventJobPayload>('events', 'local')
    try {
      await command.execute(
        {
          messageId: MESSAGE_ID,
          isDraft: false,
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
          userId: SENDER_ID,
        },
        ctx,
      )

      const firstPass = await queue.process(
        (job, context) => processEvent(job, { ...context, resolve }),
        { limit: 1 },
      )
      expect(firstPass).toMatchObject({ processed: 1, failed: 0 })
      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
      expect(siblingAttempts).toBe(1)

      const retryPass = await queue.process(
        (job, context) => processEvent(job, { ...context, resolve }),
        { limit: 1 },
      )
      expect(retryPass).toMatchObject({ processed: 1, failed: 0 })
      expect(siblingAttempts).toBe(2)
      expect(siblingScopes).toEqual([
        { tenantId: TENANT_ID, organizationId: ORG_A_ID },
        { tenantId: TENANT_ID, organizationId: ORG_A_ID },
      ])
      // Already-succeeded workflow subscriber is never replayed on retry.
      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
      expect(await queue.getJobCounts()).toMatchObject({ completed: 2, waiting: 0, failed: 0 })
    } finally {
      await queue.close()
    }
  })

  it('rejects absent or spoofed-payload scope on both persistent worker and inline paths', async () => {
    const { command, bus, resolve, ctx } = createBoundaryHarness({ organizationId: null })
    const queue = createQueue<EventJobPayload>('events', 'local')
    try {
      // 1. Tenant-wide draft (organizationId: null) must not trigger org-scoped workflows.
      await command.execute(
        {
          messageId: MESSAGE_ID,
          isDraft: false,
          tenantId: TENANT_ID,
          organizationId: null,
          userId: SENDER_ID,
        },
        ctx,
      )

      // 2. Spoofed payload scope with omitted emit options must be discarded by the workflow trigger.
      await bus.emit(
        'messages.message.sent',
        { messageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID },
        { persistent: true },
      )

      const queuedResult = await queue.process(
        (job, context) => processEvent(job, { ...context, resolve }),
        { limit: 10 },
      )
      expect(queuedResult).toMatchObject({ processed: 2, failed: 0 })
      expect(startWorkflowMock).not.toHaveBeenCalled()

      // 3. Inline delivery with omitted emit options also discards payload-only scope.
      process.env.OM_EVENTS_SINGLE_DELIVERY = 'false'
      await bus.emit(
        'messages.message.sent',
        { messageId: MESSAGE_ID, tenantId: TENANT_ID, organizationId: ORG_B_ID },
        { persistent: true },
      )
      expect(startWorkflowMock).not.toHaveBeenCalled()

      // 4. Mismatched payload organizationId cannot override trusted emit options.
      await bus.emit(
        'messages.message.sent',
        { messageId: MESSAGE_ID, tenantId: '00000000-0000-4000-8000-000000000099', organizationId: ORG_B_ID },
        { persistent: true, tenantId: TENANT_ID, organizationId: ORG_A_ID },
      )
      expect(startWorkflowMock).toHaveBeenCalledTimes(1)
      expect(startWorkflowMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          workflowId: 'wf-org-a-message-sent',
          tenantId: TENANT_ID,
          organizationId: ORG_A_ID,
        }),
        expect.anything(),
      )
      expect(startWorkflowMock).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ workflowId: 'wf-org-b-message-sent' }),
        expect.anything(),
      )
    } finally {
      await queue.close()
    }
  })
})
