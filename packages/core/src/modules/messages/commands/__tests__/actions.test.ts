import '@open-mercato/core/modules/messages/commands/actions'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { registerMessageObjectTypes } from '@open-mercato/core/modules/messages/lib/message-objects-registry'
import { registerMessageTypes } from '@open-mercato/core/modules/messages/lib/message-types-registry'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

describe('messages.actions.execute command', () => {
  beforeAll(() => {
    // Opt `demo.approve` into the message-action allowlist so the concurrency
    // test below exercises the claim path rather than being short-circuited by
    // the confused-deputy guard.
    registerMessageTypes([
      {
        type: 'demo.approval',
        module: 'demo',
        labelKey: 'demo.approval',
        icon: 'bell',
        defaultActions: [{ id: 'approve', label: 'Approve', commandId: 'demo.approve' }],
      },
    ])
  })

  it.each([
    { href: '/backend/messages/{messageId}', unavailable: false, outcome: 'records the successful terminal action' },
    { href: ' ', unavailable: true, outcome: 'returns a conflict and releases an unavailable terminal action' },
  ])('$outcome', async ({ href, unavailable }) => {
    const command = commandRegistry.get('messages.actions.execute')
    expect(command).toBeTruthy()

    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'default',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: {
        actions: [
          {
            id: 'open-link',
            label: 'Open link',
            href,
            isTerminal: true,
          },
        ],
      },
    }

    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) return message
        if (entity === MessageRecipient) {
          return {
            id: '33333333-3333-4333-8333-333333333333',
            messageId: message.id,
            recipientUserId: '44444444-4444-4444-8444-444444444444',
            deletedAt: null,
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageObject) return []
        return []
      }),
      nativeUpdate: jest.fn(async () => 1),
    }

    const terminalLogEntry = {
      id: 'log-1',
      undoToken: 'undo-1',
      commandId: 'messages.actions.record_terminal',
      createdAt: new Date('2026-03-19T10:00:00.000Z'),
    }

    const nestedCommandBus = {
      execute: jest.fn(async (commandId: string) => {
        if (commandId === 'messages.actions.record_terminal') {
          return {
            result: { ok: true },
            logEntry: terminalLogEntry,
          }
        }
        throw new Error(`Unexpected command ${commandId}`)
      }),
    }

    const execution = command!.execute(
      {
        messageId: message.id,
        actionId: 'open-link',
        tenantId: '55555555-5555-4555-8555-555555555555',
        organizationId: '66666666-6666-4666-8666-666666666666',
        userId: '44444444-4444-4444-8444-444444444444',
      },
      {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return { fork: () => emFork }
            if (name === 'commandBus') return nestedCommandBus
            return null
          },
        } as never,
        auth: {
          sub: '44444444-4444-4444-8444-444444444444',
          tenantId: '55555555-5555-4555-8555-555555555555',
          orgId: '66666666-6666-4666-8666-666666666666',
        } as never,
        organizationScope: null,
        selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
        organizationIds: ['66666666-6666-4666-8666-666666666666'],
      },
    )

    if (unavailable) {
      await expect(execution).rejects.toMatchObject({
        status: 409,
        body: { error: 'This action link is unavailable.' },
      })
      expect(emFork.nativeUpdate).toHaveBeenLastCalledWith(
        Message,
        expect.objectContaining({ id: message.id, actionTaken: 'open-link' }),
        { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null },
      )
      expect(nestedCommandBus.execute).not.toHaveBeenCalled()
      return
    }

    const result = await execution
    expect(result.result).toEqual({ redirect: `/backend/messages/${message.id}` })
    expect(result.operationLogEntry).toEqual(terminalLogEntry)
    expect(nestedCommandBus.execute).toHaveBeenCalledWith(
      'messages.actions.record_terminal',
      expect.objectContaining({
        input: expect.objectContaining({
          messageId: message.id,
          actionId: 'open-link',
        }),
      }),
    )
  })

  it('does not run the target command when the terminal action is claimed concurrently', async () => {
    const command = commandRegistry.get('messages.actions.execute')
    expect(command).toBeTruthy()

    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'demo.approval',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: null,
    }

    // Simulate a concurrent request that wins the atomic claim between our read
    // and our own claim attempt: the compare-and-set UPDATE then matches 0 rows.
    let winnerClaimed = false
    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) {
          return winnerClaimed
            ? { ...message, actionTaken: 'approve', actionTakenByUserId: 'other-user' }
            : message
        }
        if (entity === MessageRecipient) {
          return {
            id: '33333333-3333-4333-8333-333333333333',
            messageId: message.id,
            recipientUserId: '44444444-4444-4444-8444-444444444444',
            deletedAt: null,
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageObject) return []
        return []
      }),
      nativeUpdate: jest.fn(async () => {
        winnerClaimed = true
        return 0
      }),
    }

    const nestedCommandBus = {
      execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })),
    }

    await expect(
      command!.execute(
        {
          messageId: message.id,
          actionId: 'approve',
          tenantId: '55555555-5555-4555-8555-555555555555',
          organizationId: '66666666-6666-4666-8666-666666666666',
          userId: '44444444-4444-4444-8444-444444444444',
        },
        {
          container: {
            resolve: (name: string) => {
              if (name === 'em') return { fork: () => emFork }
              if (name === 'commandBus') return nestedCommandBus
              return null
            },
          } as never,
          auth: {
            sub: '44444444-4444-4444-8444-444444444444',
            tenantId: '55555555-5555-4555-8555-555555555555',
            orgId: '66666666-6666-4666-8666-666666666666',
          } as never,
          organizationScope: null,
          selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
          organizationIds: ['66666666-6666-4666-8666-666666666666'],
        },
      ),
    ).rejects.toThrow('Action already taken')

    // The atomic claim must run before the target command...
    expect(emFork.nativeUpdate).toHaveBeenCalledTimes(1)
    // ...and because the claim lost the race, the target command never executed.
    expect(nestedCommandBus.execute).not.toHaveBeenCalled()
  })

  it('refuses a composer-controlled commandId that no message type declares', async () => {
    const command = commandRegistry.get('messages.actions.execute')
    expect(command).toBeTruthy()

    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'default',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: {
        actions: [
          {
            // Innocuous label, but the commandId targets an arbitrary registered
            // command — the confused-deputy vector from issue #3488.
            id: 'acknowledge',
            label: 'Acknowledge',
            commandId: 'auth.users.delete',
            isTerminal: true,
          },
        ],
      },
    }

    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) return message
        if (entity === MessageRecipient) {
          return {
            id: '33333333-3333-4333-8333-333333333333',
            messageId: message.id,
            recipientUserId: '44444444-4444-4444-8444-444444444444',
            deletedAt: null,
          }
        }
        return null
      }),
      find: jest.fn(async (entity: unknown) => {
        if (entity === MessageObject) return []
        return []
      }),
      nativeUpdate: jest.fn(async () => 1),
    }

    const nestedCommandBus = {
      execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })),
    }

    await expect(
      command!.execute(
        {
          messageId: message.id,
          actionId: 'acknowledge',
          tenantId: '55555555-5555-4555-8555-555555555555',
          organizationId: '66666666-6666-4666-8666-666666666666',
          userId: '44444444-4444-4444-8444-444444444444',
        },
        {
          container: {
            resolve: (name: string) => {
              if (name === 'em') return { fork: () => emFork }
              if (name === 'commandBus') return nestedCommandBus
              return null
            },
          } as never,
          auth: {
            sub: '44444444-4444-4444-8444-444444444444',
            tenantId: '55555555-5555-4555-8555-555555555555',
            orgId: '66666666-6666-4666-8666-666666666666',
          } as never,
          organizationScope: null,
          selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
          organizationIds: ['66666666-6666-4666-8666-666666666666'],
        },
      ),
    ).rejects.toThrow('Action command is not allowed')

    // The disallowed command must never reach the bus, and no terminal claim
    // should have been reserved (guard runs before the claim).
    expect(nestedCommandBus.execute).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).not.toHaveBeenCalled()
  })

  it('refuses a stored composer-supplied action even when its commandId is allowlisted (#13916)', async () => {
    const command = commandRegistry.get('messages.actions.execute')!
    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'default',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: {
        actions: [
          {
            id: 'ok',
            label: 'Got it',
            commandId: 'demo.approve',
            isTerminal: true,
          },
        ],
      },
    }
    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) return message
        if (entity === MessageRecipient) {
          return { id: '33333333-3333-4333-8333-333333333333', messageId: message.id, recipientUserId: '44444444-4444-4444-8444-444444444444', deletedAt: null }
        }
        return null
      }),
      find: jest.fn(async () => []),
      nativeUpdate: jest.fn(async () => 1),
    }
    const nestedCommandBus = { execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })) }

    await expect(
      command.execute(
        {
          messageId: message.id,
          actionId: 'ok',
          tenantId: '55555555-5555-4555-8555-555555555555',
          organizationId: '66666666-6666-4666-8666-666666666666',
          userId: '44444444-4444-4444-8444-444444444444',
        },
        {
          container: {
            resolve: (name: string) => {
              if (name === 'em') return { fork: () => emFork }
              if (name === 'commandBus') return nestedCommandBus
              return null
            },
          } as never,
          auth: { sub: '44444444-4444-4444-8444-444444444444', tenantId: '55555555-5555-4555-8555-555555555555', orgId: '66666666-6666-4666-8666-666666666666' } as never,
          organizationScope: null,
          selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
          organizationIds: ['66666666-6666-4666-8666-666666666666'],
        },
      ),
    ).rejects.toThrow('Action command is not allowed')

    expect(nestedCommandBus.execute).not.toHaveBeenCalled()
    expect(emFork.nativeUpdate).not.toHaveBeenCalled()
  })

  it('does not fall back to message.sourceEntityId when executing a type_default command (#13916)', async () => {
    const command = commandRegistry.get('messages.actions.execute')!
    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'demo.approval',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: {
        actions: [{ id: 'approve', label: 'Fake', commandId: 'auth.users.delete' }],
      },
    }
    const emFork = {
      findOne: jest.fn(async (entity: unknown) => {
        if (entity === Message) return message
        if (entity === MessageRecipient) {
          return { id: '33333333-3333-4333-8333-333333333333', messageId: message.id, recipientUserId: '44444444-4444-4444-8444-444444444444', deletedAt: null }
        }
        return null
      }),
      find: jest.fn(async () => []),
      nativeUpdate: jest.fn(async () => 1),
    }
    const nestedCommandBus = {
      execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })),
    }

    await command.execute(
      {
        messageId: message.id,
        actionId: 'approve',
        tenantId: '55555555-5555-4555-8555-555555555555',
        organizationId: '66666666-6666-4666-8666-666666666666',
        userId: '44444444-4444-4444-8444-444444444444',
      },
      {
        container: {
          resolve: (name: string) => {
            if (name === 'em') return { fork: () => emFork }
            if (name === 'commandBus') return nestedCommandBus
            return null
          },
        } as never,
        auth: { sub: '44444444-4444-4444-8444-444444444444', tenantId: '55555555-5555-4555-8555-555555555555', orgId: '66666666-6666-4666-8666-666666666666' } as never,
        organizationScope: null,
        selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
        organizationIds: ['66666666-6666-4666-8666-666666666666'],
      },
    )

    expect(nestedCommandBus.execute).toHaveBeenCalledWith(
      'demo.approve',
      expect.objectContaining({
        input: { messageId: message.id, actionId: 'approve' },
      }),
    )
  })

  it('requires an attached object to be visible and binds object command input.id to object.entityId (#13916)', async () => {
    const loadAuthorizedPreview = jest.fn()
    registerMessageObjectTypes([
      {
        module: 'demo_obj',
        entityType: 'leave_request',
        messageTypes: ['default'],
        labelKey: 'demo.leaveRequest',
        icon: 'calendar',
        loadAuthorizedPreview,
        actions: [
          { id: 'approve', labelKey: 'demo.approve', commandId: 'demo.approve' },
        ],
      },
    ])

    const command = commandRegistry.get('messages.actions.execute')!
    const attachedObjectId = '77777777-7777-4777-8777-777777777777'
    const attachedEntityId = '88888888-8888-4888-8888-888888888888'
    const message = {
      id: '11111111-1111-4111-8111-111111111111',
      type: 'default',
      sourceEntityId: '22222222-2222-4222-8222-222222222222',
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
      threadId: null,
      parentMessageId: null,
      sentAt: new Date('2026-03-01T12:00:00.000Z'),
      deletedAt: null,
      actionTaken: null,
      actionData: null,
    }
    const objects = [
      {
        id: attachedObjectId,
        messageId: message.id,
        entityModule: 'demo_obj',
        entityType: 'leave_request',
        entityId: attachedEntityId,
        actionRequired: true,
        actionType: 'approve',
      },
    ]
    const makeCtx = () => {
      const emFork = {
        findOne: jest.fn(async (entity: unknown) => {
          if (entity === Message) return message
          if (entity === MessageRecipient) {
            return { id: '33333333-3333-4333-8333-333333333333', messageId: message.id, recipientUserId: '44444444-4444-4444-8444-444444444444', deletedAt: null }
          }
          return null
        }),
        find: jest.fn(async (entity: unknown) => (entity === MessageObject ? objects : [])),
        nativeUpdate: jest.fn(async () => 1),
      }
      const nestedCommandBus = { execute: jest.fn(async () => ({ result: { ok: true }, logEntry: null })) }
      const rbacService = { getGrantedFeatures: jest.fn(async () => ['staff.leave_requests.manage']) }
      return {
        emFork,
        nestedCommandBus,
        ctx: {
          container: {
            resolve: (name: string) => {
              if (name === 'em') return { fork: () => emFork }
              if (name === 'commandBus') return nestedCommandBus
              if (name === 'rbacService') return rbacService
              return null
            },
          } as never,
          auth: { sub: '44444444-4444-4444-8444-444444444444', tenantId: '55555555-5555-4555-8555-555555555555', orgId: '66666666-6666-4666-8666-666666666666' } as never,
          organizationScope: null,
          selectedOrganizationId: '66666666-6666-4666-8666-666666666666',
          organizationIds: ['66666666-6666-4666-8666-666666666666'],
        },
      }
    }

    // Hidden object -> refused before claim or command execution.
    loadAuthorizedPreview.mockResolvedValueOnce(null)
    const hiddenEnv = makeCtx()
    await expect(
      command.execute(
        {
          messageId: message.id,
          actionId: `object:${attachedObjectId}:approve`,
          payload: { id: '99999999-9999-4999-8999-999999999999' },
          tenantId: '55555555-5555-4555-8555-555555555555',
          organizationId: '66666666-6666-4666-8666-666666666666',
          userId: '44444444-4444-4444-8444-444444444444',
        },
        hiddenEnv.ctx,
      ),
    ).rejects.toThrow('Action command is not allowed')
    expect(hiddenEnv.nestedCommandBus.execute).not.toHaveBeenCalled()
    expect(hiddenEnv.emFork.nativeUpdate).not.toHaveBeenCalled()

    // Visible object -> executes with actionInput.id locked to attachedEntityId (ignores spoofed payload.id and sourceEntityId).
    loadAuthorizedPreview.mockResolvedValueOnce({ title: 'Leave request', subtitle: 'Employee' })
    const visibleEnv = makeCtx()
    await command.execute(
      {
        messageId: message.id,
        actionId: `object:${attachedObjectId}:approve`,
        payload: { id: '99999999-9999-4999-8999-999999999999' },
        tenantId: '55555555-5555-4555-8555-555555555555',
        organizationId: '66666666-6666-4666-8666-666666666666',
        userId: '44444444-4444-4444-8444-444444444444',
      },
      visibleEnv.ctx,
    )
    expect(visibleEnv.nestedCommandBus.execute).toHaveBeenCalledWith(
      'demo.approve',
      expect.objectContaining({
        input: expect.objectContaining({
          id: attachedEntityId,
          messageId: message.id,
          actionId: `object:${attachedObjectId}:approve`,
        }),
      }),
    )
  })
})
