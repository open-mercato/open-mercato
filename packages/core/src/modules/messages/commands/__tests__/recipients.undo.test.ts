import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { MessageRecipient } from '../../data/entities'

const mockRegisteredCommands = new Map<string, CommandHandler>()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: CommandHandler) => mockRegisteredCommands.set(command.id, command),
}))

jest.mock('../../events', () => ({ emitMessagesEvent: jest.fn() }))

const recipientId = '11111111-1111-4111-8111-111111111111'
const messageId = '22222222-2222-4222-8222-222222222222'
const recipientUserId = '33333333-3333-4333-8333-333333333333'
const archivedAt = '2026-11-01T12:00:00.000Z'
const before = {
  id: recipientId,
  messageId,
  recipientUserId,
  status: 'archived',
  readAt: null,
  archivedAt,
  deletedAt: null,
}

function undoFor(commandId: string) {
  const undo = mockRegisteredCommands.get(`messages.recipients.${commandId}`)?.undo
  if (!undo) throw new Error(`[internal] Missing undo handler for ${commandId}`)
  return undo
}

function buildContext() {
  const nativeUpdate = jest.fn()
  const ctx = {
    container: { resolve: () => ({ fork: () => ({ nativeUpdate }) }) },
  } as unknown as Parameters<NonNullable<CommandHandler['undo']>>[0]['ctx']
  return { ctx, nativeUpdate }
}

describe('message recipient undo', () => {
  beforeAll(() => {
    require('../recipients')
  })

  it.each(['mark_read', 'mark_unread', 'archive', 'unarchive'])(
    '%s restores read and archive metadata only for a live recipient',
    async (commandId) => {
      const { ctx, nativeUpdate } = buildContext()

      await undoFor(commandId)({ input: undefined, logEntry: { snapshotBefore: before }, ctx })

      expect(nativeUpdate).toHaveBeenCalledTimes(1)
      expect(nativeUpdate).toHaveBeenCalledWith(MessageRecipient, {
        id: recipientId,
        messageId,
        recipientUserId,
        deletedAt: null,
        status: { $ne: 'deleted' },
      }, {
        status: 'archived',
        readAt: null,
        archivedAt: new Date(archivedAt),
      })
    },
  )

  it('leaves the recipient untouched when no prior snapshot exists', async () => {
    const { ctx, nativeUpdate } = buildContext()

    await undoFor('archive')({ input: undefined, logEntry: {}, ctx })

    expect(nativeUpdate).not.toHaveBeenCalled()
  })
})
