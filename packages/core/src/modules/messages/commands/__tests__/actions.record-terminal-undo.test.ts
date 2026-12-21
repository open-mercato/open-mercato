import '@open-mercato/core/modules/messages/commands/actions'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { registerCommand, unregisterCommand } from '@open-mercato/shared/lib/commands'
import { Message, MessageObject, MessageRecipient } from '@open-mercato/core/modules/messages/data/entities'
import { registerMessageTypes } from '@open-mercato/core/modules/messages/lib/message-types-registry'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator, createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import enTranslations from '../../i18n/en.json'
import plTranslations from '../../i18n/pl.json'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => null),
}))

const TENANT_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_TENANT_ID = '77777777-7777-4777-8777-777777777777'
const ORG_ID = '66666666-6666-4666-8666-666666666666'
const OTHER_ORG_ID = '88888888-8888-4888-8888-888888888888'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'

const NON_UNDOABLE_TYPE = 'test_7347.non_undoable'
const NO_UNDO_HANDLER_TYPE = 'test_7347.no_undo_handler'
const REVERSIBLE_TYPE = 'test_7347.reversible'

const NON_UNDOABLE_CMD = 'test_7347.external_send'
const NO_UNDO_HANDLER_CMD = 'test_7347.no_undo_handler'
const REVERSIBLE_CMD = 'test_7347.reversible_action'

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: MESSAGE_ID,
    type: NON_UNDOABLE_TYPE,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    deletedAt: null,
    actionTaken: 'approve_send',
    actionTakenByUserId: USER_ID,
    actionTakenAt: new Date('2026-12-19T12:00:00.000Z'),
    actionResult: { ok: true, sentMessageId: '99999999-9999-4999-8999-999999999999' },
    actionData: null,
    ...overrides,
  }
}

function makeCtx(message: Record<string, unknown> | null, tenantId: string | null = TENANT_ID) {
  const emFork = {
    findOne: jest.fn(async (entity: unknown, where?: Record<string, unknown>) => {
      if (entity === Message) {
        if (!message) return null
        if (where?.tenantId && message.tenantId !== where.tenantId) return null
        if (where?.deletedAt === null && message.deletedAt !== null) return null
        return message
      }
      if (entity === MessageRecipient) {
        return {
          id: '33333333-3333-4333-8333-333333333333',
          messageId: MESSAGE_ID,
          recipientUserId: USER_ID,
          deletedAt: null,
        }
      }
      return null
    }),
    find: jest.fn(async (entity: unknown) => {
      if (entity === MessageObject) return []
      return []
    }),
    flush: jest.fn(async () => {}),
  }

  return {
    emFork,
    ctx: {
      container: {
        resolve: (name: string) => (name === 'em' ? { fork: () => emFork } : null),
      } as never,
      auth: { sub: USER_ID, tenantId, orgId: ORG_ID } as never,
      organizationScope: null,
      selectedOrganizationId: ORG_ID,
      organizationIds: [ORG_ID],
    },
  }
}

describe('messages.actions.record_terminal replay and undo safety (#7347)', () => {
  beforeAll(() => {
    registerMessageTypes([
      {
        type: NON_UNDOABLE_TYPE,
        module: 'test_7347',
        labelKey: 'test_7347.non_undoable',
        icon: 'send',
        defaultActions: [
          { id: 'approve_send', label: 'Approve and send', commandId: NON_UNDOABLE_CMD, isTerminal: true },
        ],
      },
      {
        type: NO_UNDO_HANDLER_TYPE,
        module: 'test_7347',
        labelKey: 'test_7347.no_undo_handler',
        icon: 'send',
        defaultActions: [
          { id: 'dispatch', label: 'Dispatch', commandId: NO_UNDO_HANDLER_CMD, isTerminal: true },
        ],
      },
      {
        type: REVERSIBLE_TYPE,
        module: 'test_7347',
        labelKey: 'test_7347.reversible',
        icon: 'check',
        defaultActions: [
          { id: 'confirm', label: 'Confirm', commandId: REVERSIBLE_CMD, isTerminal: true },
        ],
      },
    ])

    registerCommand({
      id: NON_UNDOABLE_CMD,
      isUndoable: false,
      execute: async () => ({ ok: true }),
      undo: async () => {},
    })
    registerCommand({
      id: NO_UNDO_HANDLER_CMD,
      execute: async () => ({ ok: true }),
    })
    registerCommand({
      id: REVERSIBLE_CMD,
      execute: async () => ({ ok: true }),
      undo: async () => {},
    })
  })

  afterAll(() => {
    unregisterCommand(NON_UNDOABLE_CMD)
    unregisterCommand(NO_UNDO_HANDLER_CMD)
    unregisterCommand(REVERSIBLE_CMD)
  })

  beforeEach(() => {
    jest.mocked(getTelemetryRuntime).mockReturnValue(undefined)
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale: 'en',
      dict: enTranslations,
      t: createTranslator(enTranslations),
      translate: createFallbackTranslator(enTranslations),
    })
  })

  it.each([
    { label: 'isUndoable: false command', type: NON_UNDOABLE_TYPE, actionId: 'approve_send' },
    { label: 'command without undo handler', type: NO_UNDO_HANDLER_TYPE, actionId: 'dispatch' },
    { label: 'missing action definition', type: 'default', actionId: 'missing' },
  ])('marks buildLog replayable: false for $label', async ({ type, actionId }) => {
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const message = makeMessage({ type, actionTaken: actionId })
    const { ctx } = makeCtx(message)

    const logMeta = await command.buildLog!({
      input: {
        messageId: MESSAGE_ID,
        actionId,
        result: { ok: true },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        previousState: {
          actionTaken: null,
          actionTakenByUserId: null,
          actionTakenAt: null,
          actionResult: null,
        },
      },
      result: { ok: true },
      ctx,
      snapshots: {
        after: {
          actionTaken: actionId,
          actionTakenByUserId: USER_ID,
          actionTakenAt: '2026-12-19T12:00:00.000Z',
          actionResult: { ok: true },
        },
      },
    })

    expect(logMeta).toMatchObject({
      replayable: false,
      resourceKind: 'messages.message',
      resourceId: MESSAGE_ID,
      actionLabel: 'Execute message terminal action',
    })
  })

  it('keeps buildLog replayable for reversible command and link actions', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!

    const reversible = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    const reversibleMeta = await command.buildLog!({
      input: {
        messageId: MESSAGE_ID,
        actionId: 'confirm',
        result: { ok: true },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      result: { ok: true },
      ctx: makeCtx(reversible).ctx,
      snapshots: {},
    })
    expect(reversibleMeta?.replayable).toBeUndefined()

    const link = makeMessage({
      type: 'default',
      actionTaken: 'open-link',
      actionData: {
        actions: [{ id: 'open-link', label: 'Open link', href: '/backend/messages', isTerminal: true }],
      },
    })
    const linkMeta = await command.buildLog!({
      input: {
        messageId: MESSAGE_ID,
        actionId: 'open-link',
        result: { redirect: '/backend/messages' },
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      result: { ok: true },
      ctx: makeCtx(link).ctx,
      snapshots: {},
    })
    expect(linkMeta?.replayable).toBeUndefined()
  })

  it.each([
    ['en', enTranslations],
    ['pl', plTranslations],
  ] as const)('rejects an already-issued undo token for a non-undoable command in %s without clearing action state', async (locale, dict) => {
    jest.mocked(resolveTranslations).mockResolvedValue({
      locale,
      dict,
      t: createTranslator(dict),
      translate: createFallbackTranslator(dict),
    })
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const message = makeMessage({ type: NON_UNDOABLE_TYPE, actionTaken: 'approve_send' })
    const { ctx, emFork } = makeCtx(message)

    await expect(
      command.undo!({
        input: undefined,
        ctx,
        logEntry: {
          resourceKind: 'messages.message',
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: {
            __redoInput: { messageId: MESSAGE_ID, actionId: 'approve_send' },
            undo: {
              before: {
                actionTaken: null,
                actionTakenByUserId: null,
                actionTakenAt: null,
                actionResult: null,
              },
              after: {
                actionTaken: 'approve_send',
                actionTakenByUserId: USER_ID,
                actionTakenAt: '2026-12-19T12:00:00.000Z',
                actionResult: { ok: true, sentMessageId: '99999999-9999-4999-8999-999999999999' },
              },
            },
          },
        },
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: dict['messages.errors.terminalActionNotUndoable'] },
    })

    expect(message.actionTaken).toBe('approve_send')
    expect(message.actionTakenByUserId).toBe(USER_ID)
    expect(message.actionResult).toEqual({ ok: true, sentMessageId: '99999999-9999-4999-8999-999999999999' })
    expect(emFork.flush).not.toHaveBeenCalled()
  })

  it('rejects a legacy undo token that only carries snapshotBefore/snapshotAfter', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const message = makeMessage({ type: NO_UNDO_HANDLER_TYPE, actionTaken: 'dispatch' })
    const { ctx, emFork } = makeCtx(message)

    await expect(
      command.undo!({
        input: undefined,
        ctx,
        logEntry: {
          resourceKind: 'messages.message',
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: null,
          snapshotBefore: {
            actionTaken: null,
            actionTakenByUserId: null,
            actionTakenAt: null,
            actionResult: null,
          },
          snapshotAfter: {
            actionTaken: 'dispatch',
            actionTakenByUserId: USER_ID,
            actionTakenAt: '2026-12-19T12:00:00.000Z',
            actionResult: { ok: true },
          },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    expect(message.actionTaken).toBe('dispatch')
    expect(emFork.flush).not.toHaveBeenCalled()
  })

  it('rejects a legacy undo token that only carries __redoInput actionId', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const message = makeMessage({ type: NO_UNDO_HANDLER_TYPE, actionTaken: 'dispatch' })
    const { ctx, emFork } = makeCtx(message)

    await expect(
      command.undo!({
        input: undefined,
        ctx,
        logEntry: {
          resourceKind: 'messages.message',
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: {
            __redoInput: { messageId: MESSAGE_ID, actionId: 'dispatch' },
            undo: {
              before: {
                actionTaken: null,
                actionTakenByUserId: null,
                actionTakenAt: null,
                actionResult: null,
              },
              after: null,
            },
          },
          snapshotAfter: null,
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    expect(message.actionTaken).toBe('dispatch')
    expect(emFork.flush).not.toHaveBeenCalled()
  })

  it('rejects a malformed legacy row with null snapshotBefore and non-undoable snapshotAfter', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const message = makeMessage({ type: NON_UNDOABLE_TYPE, actionTaken: 'approve_send' })
    const { ctx, emFork } = makeCtx(message)

    await expect(
      command.undo!({
        input: undefined,
        ctx,
        logEntry: {
          resourceKind: 'messages.message',
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: null,
          snapshotBefore: null,
          snapshotAfter: {
            actionTaken: 'approve_send',
            actionTakenByUserId: USER_ID,
            actionTakenAt: '2026-12-19T12:00:00.000Z',
            actionResult: { ok: true },
          },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    expect(message.actionTaken).toBe('approve_send')
    expect(emFork.flush).not.toHaveBeenCalled()
  })

  it('fails closed and reports telemetry when commandRegistry.load throws', async () => {
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError } as never)
    const loadError = new Error('loader exploded')
    const getSpy = jest.spyOn(commandRegistry, 'get').mockImplementation((id: string) => {
      if (id === REVERSIBLE_CMD) return null
      return Object.getPrototypeOf(commandRegistry).get.call(commandRegistry, id)
    })
    const loadSpy = jest.spyOn(commandRegistry, 'load').mockRejectedValueOnce(loadError)

    try {
      const command = commandRegistry.get('messages.actions.record_terminal')!
      const message = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
      const { ctx, emFork } = makeCtx(message)

      const logMeta = await command.buildLog!({
        input: {
          messageId: MESSAGE_ID,
          actionId: 'confirm',
          result: { ok: true },
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          userId: USER_ID,
        },
        result: { ok: true },
        ctx,
        snapshots: {},
      })
      expect(logMeta).toMatchObject({ replayable: false })
      expect(reportError).toHaveBeenCalledWith(loadError, {
        module: 'messages',
        code: 'messages.terminal_action_undoability_lookup_failed',
        attributes: { commandId: REVERSIBLE_CMD },
      })

      reportError.mockClear()
      loadSpy.mockRejectedValueOnce(loadError)
      await expect(
        command.undo!({
          input: undefined,
          ctx,
          logEntry: {
            resourceId: MESSAGE_ID,
            tenantId: TENANT_ID,
            organizationId: ORG_ID,
            commandPayload: {
              undo: {
                before: { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null, actionResult: null },
                after: { actionTaken: 'confirm', actionTakenByUserId: USER_ID, actionTakenAt: '2026-12-19T12:00:00.000Z', actionResult: { ok: true } },
              },
            },
          },
        }),
      ).rejects.toMatchObject({ status: 409 })
      expect(emFork.flush).not.toHaveBeenCalled()
      expect(reportError).toHaveBeenCalledWith(loadError, {
        module: 'messages',
        code: 'messages.terminal_action_undoability_lookup_failed',
        attributes: { commandId: REVERSIBLE_CMD },
      })
    } finally {
      getSpy.mockRestore()
      loadSpy.mockRestore()
    }
  })

  it('rejects cross-tenant, wrong-organization, omitted-organization, unknown-actionId, and mismatched-action undo attempts', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!
    const baseBefore = {
      actionTaken: null,
      actionTakenByUserId: null,
      actionTakenAt: null,
      actionResult: null,
    }

    const crossTenantMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(crossTenantMsg, OTHER_TENANT_ID).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: { undo: { before: baseBefore, after: { ...baseBefore, actionTaken: 'confirm' } } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    const tenantlessAuthMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(tenantlessAuthMsg, null).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: { undo: { before: baseBefore, after: { ...baseBefore, actionTaken: 'confirm' } } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    const wrongOrgMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(wrongOrgMsg).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: OTHER_ORG_ID,
          commandPayload: { undo: { before: baseBefore, after: { ...baseBefore, actionTaken: 'confirm' } } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    const omittedOrgMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(omittedOrgMsg).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          commandPayload: { undo: { before: baseBefore, after: { ...baseBefore, actionTaken: 'confirm' } } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    const unknownActionMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(unknownActionMsg).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: { undo: { before: baseBefore, after: null } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })

    const mismatchedMsg = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'other_action' })
    await expect(
      command.undo!({
        input: undefined,
        ctx: makeCtx(mismatchedMsg).ctx,
        logEntry: {
          resourceId: MESSAGE_ID,
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          commandPayload: { undo: { before: baseBefore, after: { ...baseBefore, actionTaken: 'confirm' } } },
        },
      }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('still allows undoing reversible command actions and link actions', async () => {
    const command = commandRegistry.get('messages.actions.record_terminal')!

    const reversible = makeMessage({ type: REVERSIBLE_TYPE, actionTaken: 'confirm' })
    const reversibleCtx = makeCtx(reversible)
    await command.undo!({
      input: undefined,
      ctx: reversibleCtx.ctx,
      logEntry: {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        commandPayload: {
          undo: {
            before: { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null, actionResult: null },
            after: { actionTaken: 'confirm', actionTakenByUserId: USER_ID, actionTakenAt: '2026-12-19T12:00:00.000Z', actionResult: { ok: true } },
          },
        },
      },
    })
    expect(reversible.actionTaken).toBeNull()
    expect(reversible.actionTakenByUserId).toBeNull()
    expect(reversible.actionTakenAt).toBeNull()
    expect(reversible.actionResult).toBeNull()
    expect(reversibleCtx.emFork.flush).toHaveBeenCalledTimes(1)

    const link = makeMessage({
      type: 'default',
      actionTaken: 'open-link',
      actionData: {
        actions: [{ id: 'open-link', label: 'Open link', href: '/backend/messages', isTerminal: true }],
      },
    })
    const linkCtx = makeCtx(link)
    await command.undo!({
      input: undefined,
      ctx: linkCtx.ctx,
      logEntry: {
        resourceId: MESSAGE_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        commandPayload: {
          undo: {
            before: { actionTaken: null, actionTakenByUserId: null, actionTakenAt: null, actionResult: null },
            after: { actionTaken: 'open-link', actionTakenByUserId: USER_ID, actionTakenAt: '2026-12-19T12:00:00.000Z', actionResult: { redirect: '/backend/messages' } },
          },
        },
      },
    })
    expect(link.actionTaken).toBeNull()
    expect(linkCtx.emFork.flush).toHaveBeenCalledTimes(1)
  })
})
