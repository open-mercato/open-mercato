import {
  buildResolvedMessageActions,
  findResolvedMessageActionById,
  getMessageSafeCommandIds,
  hasDisallowedMessageActionCommand,
  isMessageSafeCommandId,
  isTerminalMessageAction,
  resolveActionCommandInput,
  resolveActionHref,
  resolveStoredMessageActionsForToken,
  type ResolvedMessageAction,
} from '../actions'
import { registerMessageObjectTypes } from '../message-objects-registry'
import { registerMessageTypes } from '../message-types-registry'
import type { Message, MessageObject } from '../../data/entities'

function createMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'message-1',
    type: 'sales.payment.update',
    threadId: null,
    parentMessageId: null,
    senderUserId: 'user-1',
    subject: 'Update payment',
    body: 'Please update payment amount',
    bodyFormat: 'text',
    priority: 'normal',
    status: 'sent',
    isDraft: false,
    sentAt: new Date('2026-02-14T10:00:00.000Z'),
    actionData: null,
    actionResult: null,
    actionTaken: null,
    actionTakenByUserId: null,
    actionTakenAt: null,
    sendViaEmail: false,
    tenantId: '11111111-1111-1111-8111-111111111111',
    organizationId: '22222222-2222-2222-8222-222222222222',
    createdAt: new Date('2026-02-14T10:00:00.000Z'),
    updatedAt: new Date('2026-02-14T10:00:00.000Z'),
    deletedAt: null,
    visibility: null,
    sourceEntityType: 'sales_payment',
    sourceEntityId: '33333333-3333-3333-8333-333333333333',
    externalEmail: null,
    externalName: null,
    ...overrides,
  } as Message
}

function createAction(overrides: Partial<ResolvedMessageAction> = {}): ResolvedMessageAction {
  return {
    id: 'object:obj-1:update_payment',
    label: 'Update payment',
    source: 'object',
    commandId: 'sales.payments.update',
    objectRef: {
      objectId: 'obj-1',
      entityModule: 'sales',
      entityType: 'sales_payment',
      entityId: '44444444-4444-4444-8444-444444444444',
    },
    ...overrides,
  }
}

describe('resolveActionCommandInput', () => {
  it('returns request body with action metadata', () => {
    const message = createMessage()
    const action = createAction()

    const input = resolveActionCommandInput(
      action,
      message,
      {
        tenantId: 'aaaaaaaa-aaaa-aaaa-8aaa-aaaaaaaaaaaa',
        organizationId: 'bbbbbbbb-bbbb-bbbb-8bbb-bbbbbbbbbbbb',
        userId: 'user-1',
      },
      { amount: 123.45 },
    )

    expect(input).toMatchObject({
      amount: 123.45,
      messageId: 'message-1',
      actionId: 'object:obj-1:update_payment',
    })
  })

  it('keeps user-provided values and sets command metadata keys', () => {
    const message = createMessage()
    const action = createAction()

    const input = resolveActionCommandInput(
      action,
      message,
      {
        tenantId: 'aaaaaaaa-aaaa-aaaa-8aaa-aaaaaaaaaaaa',
        organizationId: 'bbbbbbbb-bbbb-bbbb-8bbb-bbbbbbbbbbbb',
        userId: 'user-1',
      },
      {
        organizationId: 'cccccccc-cccc-cccc-8ccc-cccccccccccc',
        amount: 11,
        _messageId: 'override-attempt',
      },
    )

    expect(input.organizationId).toBe('cccccccc-cccc-cccc-8ccc-cccccccccccc')
    expect(input.amount).toBe(11)
    expect(input._messageId).toBe('override-attempt')
    expect(input.messageId).toBe('message-1')
    expect(input.actionId).toBe('object:obj-1:update_payment')
  })
})

describe('isTerminalMessageAction', () => {
  it('returns explicit isTerminal value when provided', () => {
    expect(isTerminalMessageAction({ isTerminal: false })).toBe(false)
    expect(isTerminalMessageAction({ isTerminal: true })).toBe(true)
  })

  it('defaults command actions to terminal', () => {
    expect(isTerminalMessageAction({ commandId: 'sales.orders.approve' })).toBe(true)
  })

  it('defaults href actions to non-terminal', () => {
    expect(isTerminalMessageAction({ href: '/backend/sales/orders/1' })).toBe(false)
  })
})

describe('resolveActionHref', () => {
  const resolutionContext = {
    tenantId: 'aaaaaaaa-aaaa-aaaa-8aaa-aaaaaaaaaaaa',
    organizationId: 'bbbbbbbb-bbbb-bbbb-8bbb-bbbbbbbbbbbb',
    userId: 'user-1',
  }

  it('returns null when the action has no href', () => {
    const action = createAction({ commandId: undefined, href: undefined })
    expect(resolveActionHref(action, createMessage(), resolutionContext)).toBeNull()
  })

  it('resolves relative hrefs and substitutes template values', () => {
    const action = createAction({
      commandId: undefined,
      href: '/backend/messages/{messageId}',
      source: 'message',
    })
    expect(resolveActionHref(action, createMessage(), resolutionContext)).toBe(
      '/backend/messages/message-1',
    )
  })

  it('rejects external destinations from stored message actions', () => {
    const storedAction = { id: 'help', label: 'Help', href: 'https://example.invalid/help' }
    const message = createMessage({ actionData: { actions: [storedAction] } })
    const action = findResolvedMessageActionById(message, [], storedAction.id)

    expect(action?.source).toBe('message')
    expect(action && resolveActionHref(action, message, resolutionContext)).toBeNull()
  })

  it.each(['type_default', 'object'] as const)('preserves destinations declared by %s actions', (source) => {
    const href = 'https://example.invalid/help'
    const action = createAction({ commandId: undefined, href, source })

    expect(resolveActionHref(action, createMessage(), resolutionContext)).toBe(href)
  })

  it('keeps safe absolute http(s) and mailto hrefs', () => {
    expect(
      resolveActionHref(
        createAction({ commandId: undefined, href: 'https://example.com/orders/1' }),
        createMessage(),
        resolutionContext,
      ),
    ).toBe('https://example.com/orders/1')
    expect(
      resolveActionHref(
        createAction({ commandId: undefined, href: 'mailto:support@example.com' }),
        createMessage(),
        resolutionContext,
      ),
    ).toBe('mailto:support@example.com')
  })

  it.each([
    'javascript:alert(document.cookie)',
    'JavaScript:alert(1)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '//evil.example.com/steal',
  ])('rejects unsafe href %s', (href) => {
    const action = createAction({ commandId: undefined, href })
    expect(resolveActionHref(action, createMessage(), resolutionContext)).toBeNull()
  })

  it('url-encodes substituted template values so they cannot break out of the path', () => {
    const action = createAction({
      commandId: undefined,
      href: '/backend/search/{messageId}',
    })
    const message = createMessage({ id: '../../evil?x=1#y' } as Partial<Message>)
    const resolved = resolveActionHref(action, message, resolutionContext)
    expect(resolved).toBe('/backend/search/..%2F..%2Fevil%3Fx%3D1%23y')
  })
})

describe('message-safe command allowlist', () => {
  it('includes command ids declared by registered message type default actions', () => {
    registerMessageTypes([
      {
        type: 'test.confused-deputy',
        module: 'test',
        labelKey: 'test.confusedDeputy',
        icon: 'bell',
        defaultActions: [
          { id: 'safe', label: 'Safe', commandId: 'test.safe_command' },
        ],
      },
    ])

    expect(getMessageSafeCommandIds().has('test.safe_command')).toBe(true)
    expect(isMessageSafeCommandId('test.safe_command')).toBe(true)
  })

  it('rejects command ids that no message type or object type declares', () => {
    expect(isMessageSafeCommandId('auth.users.delete')).toBe(false)
    expect(isMessageSafeCommandId('any.unregistered.command')).toBe(false)
  })

  it('rejects empty, blank, and non-string command ids', () => {
    expect(isMessageSafeCommandId('')).toBe(false)
    expect(isMessageSafeCommandId('   ')).toBe(false)
    expect(isMessageSafeCommandId(undefined)).toBe(false)
    expect(isMessageSafeCommandId(null)).toBe(false)
    expect(isMessageSafeCommandId(42)).toBe(false)
  })
})

describe('buildResolvedMessageActions precedence and command provenance (#13916)', () => {
  beforeAll(() => {
    registerMessageTypes([
      {
        type: 'test.precedence_confirm',
        module: 'test',
        labelKey: 'test.precedenceConfirm',
        icon: 'check',
        defaultActions: [
          {
            id: 'confirmation',
            label: 'Confirm',
            labelKey: 'messages.actions.confirmation',
            commandId: 'messages.confirmations.confirm',
            isTerminal: true,
            confirmRequired: true,
          },
        ],
      },
    ])
    registerMessageObjectTypes([
      {
        module: 'test_mod',
        entityType: 'leave_request',
        messageTypes: ['default', 'test.precedence_confirm'],
        labelKey: 'test.leaveRequest',
        icon: 'calendar',
        actions: [
          {
            id: 'approve',
            labelKey: 'test.actions.approve',
            commandId: 'staff.leave-requests.accept',
          },
          {
            id: 'view',
            labelKey: 'common.view',
            href: '/backend/staff/leave-requests/{entityId}',
            isTerminal: false,
          },
        ],
      },
    ])
  })

  it('lets message type defaultActions win when a stored message action uses the same id', () => {
    const message = createMessage({
      type: 'test.precedence_confirm',
      actionData: {
        actions: [
          {
            id: ' confirmation ',
            label: 'Got it',
            commandId: 'staff.leave-requests.accept',
            confirmRequired: false,
          },
          {
            id: 'extra',
            label: 'Open inbox',
            href: '/backend/messages',
          },
        ],
      },
    })

    const resolved = buildResolvedMessageActions(message, [])
    expect(resolved?.actions).toHaveLength(2)
    expect(resolved?.actions[0]).toMatchObject({
      id: 'confirmation',
      label: 'Confirm',
      commandId: 'messages.confirmations.confirm',
      confirmRequired: true,
      source: 'type_default',
    })
    expect(resolved?.actions[1]).toMatchObject({
      id: 'extra',
      label: 'Open inbox',
      href: '/backend/messages',
      source: 'message',
    })
  })

  it('omits stored message command actions when omitDisallowedMessageCommands is set and flags them via hasDisallowedMessageActionCommand', () => {
    const message = createMessage({
      type: 'default',
      actionData: {
        actions: [
          { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept', isTerminal: true },
          { id: 'open', label: 'Open', href: '/backend/messages' },
        ],
      },
    })

    const raw = findResolvedMessageActionById(message, [], 'ok')
    expect(raw).not.toBeNull()
    expect(hasDisallowedMessageActionCommand(raw!)).toBe(true)

    const forDisplay = buildResolvedMessageActions(message, [], { omitDisallowedMessageCommands: true })
    expect(forDisplay?.actions.map((entry) => entry.id)).toEqual(['open'])
  })

  it('filters object command actions by visibleObjectIds, message type compatibility, and avoids sender actionLabel on command buttons', () => {
    const attached = {
      id: 'obj-1',
      messageId: 'message-1',
      entityModule: 'test_mod',
      entityType: 'leave_request',
      entityId: '99999999-9999-4999-8999-999999999999',
      actionRequired: true,
      actionType: 'approve',
      actionLabel: 'Got it',
    } as MessageObject

    const visibleResult = buildResolvedMessageActions(
      createMessage({ type: 'default' }),
      [attached],
      { visibleObjectIds: new Set(['obj-1']) },
    )
    expect(visibleResult?.actions).toEqual([
      expect.objectContaining({
        id: 'object:obj-1:approve',
        label: 'approve',
        labelKey: 'test.actions.approve',
        commandId: 'staff.leave-requests.accept',
        source: 'object',
      }),
    ])

    const hiddenResult = buildResolvedMessageActions(
      createMessage({ type: 'default' }),
      [attached],
      { visibleObjectIds: new Set() },
    )
    expect(hiddenResult).toBeNull()

    const disallowedTypeResult = buildResolvedMessageActions(
      createMessage({ type: 'messages.defaultWithObjects' }),
      [attached],
      { visibleObjectIds: new Set(['obj-1']) },
    )
    expect(disallowedTypeResult).toBeNull()
  })

  it('strips stored commandId and default-colliding actions for token views', () => {
    const message = createMessage({
      type: 'test.precedence_confirm',
      actionData: {
        primaryActionId: 'ok',
        actions: [
          { id: 'confirmation', label: 'Fake confirm', href: '/backend/messages' },
          { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept' },
          { id: 'open', label: 'Open', href: '/backend/messages' },
        ],
      },
    })

    expect(resolveStoredMessageActionsForToken(message)).toEqual({
      actions: [{ id: 'open', label: 'Open', href: '/backend/messages' }],
    })
  })
})
