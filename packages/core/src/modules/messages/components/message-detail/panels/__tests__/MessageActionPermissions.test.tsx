/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MessageObjectDetail } from '@open-mercato/ui/backend/messages/MessageObjectDetail'
import { DefaultMessageActions } from '../../../defaults/DefaultMessageActions'
import { configureMessageUiComponentRegistry } from '../../../utils/typeUiRegistry'
import type { MessageAction, MessageDetail } from '../../types'
import { MessageDetailActionsSection } from '../actions-panel'
import { MessageDetailObjectsSection } from '../objects-panel'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

const messageAction = { id: 'open-inbox', label: 'Open inbox', href: '/backend/messages' } satisfies MessageAction
const messageDetail: MessageDetail = {
  id: 'message-1',
  type: 'default',
  typeDefinition: { labelKey: 'messages.types.default', icon: 'mail', allowReply: true, allowForward: true },
  isDraft: false,
  canEditDraft: false,
  canArchive: true,
  isArchived: false,
  senderUserId: 'sender',
  subject: 'Message with action',
  body: 'Message body',
  bodyFormat: 'text',
  priority: 'normal',
  recipients: [],
  objects: [],
  thread: [],
  isRead: true,
}

describe('message detail action visibility', () => {
  afterEach(() => {
    configureMessageUiComponentRegistry({
      listItemComponents: {},
      contentComponents: {},
      actionsComponents: {},
      objectDetailComponents: {},
      objectPreviewComponents: {},
    })
  })

  it.each([DefaultMessageActions, null])('requires action permission for the message renderer %p', (ActionsComponent) => {
    const executeAction = jest.fn()
    const executeActionById = jest.fn()
    const props = {
      detail: messageDetail,
      messageActions: [messageAction],
      ActionsComponent,
      executingActionId: null,
      onExecuteAction: executeAction,
      onExecuteActionById: executeActionById,
    }

    const { rerender } = render(<MessageDetailActionsSection {...props} canExecuteActions={false} />)
    expect(screen.queryByRole('heading', { name: 'Actions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: messageAction.label })).not.toBeInTheDocument()

    rerender(<MessageDetailActionsSection {...props} canExecuteActions />)
    fireEvent.click(screen.getByRole('button', { name: messageAction.label }))
    if (ActionsComponent) {
      expect(executeActionById).toHaveBeenCalledWith(messageAction.id)
    } else {
      expect(executeAction).toHaveBeenCalledWith(messageAction)
    }
  })

  it('keeps completed action history visible for a view-only recipient', () => {
    render(
      <MessageDetailActionsSection
        detail={{ ...messageDetail, actionTaken: messageAction.id }}
        messageActions={[messageAction]}
        canExecuteActions={false}
        ActionsComponent={DefaultMessageActions}
        executingActionId={null}
        onExecuteAction={jest.fn()}
        onExecuteActionById={jest.fn()}
      />,
    )

    expect(screen.getByText('Action taken: open-inbox (—)')).toBeVisible()
    expect(screen.queryByRole('button', { name: messageAction.label })).not.toBeInTheDocument()
  })

  it('keeps registered attached-record navigation visible while gating command actions', async () => {
    configureMessageUiComponentRegistry({
      listItemComponents: {},
      contentComponents: {},
      actionsComponents: {},
      objectDetailComponents: { 'example:record': MessageObjectDetail },
      objectPreviewComponents: {},
    })
    const navigationAction = {
      id: 'object:attachment-1:details',
      source: 'object',
      label: 'Open record details',
      href: '/backend/example/records/{entityId}',
    } satisfies MessageAction
    const commandAction = {
      id: 'object:attachment-1:approve',
      source: 'object',
      label: 'Approve record',
      commandId: 'example.records.approve',
    } satisfies MessageAction
    const storedAction = {
      id: 'object:attachment-1:inbox',
      source: 'message',
      label: 'Inbox',
      href: '/backend/messages',
    } satisfies MessageAction
    const props = {
      detail: {
        ...messageDetail,
        objects: [{
          id: 'attachment-1',
          entityModule: 'example',
          entityType: 'record',
          entityId: 'record-1',
          actionRequired: true,
        }],
      },
      objectActionsByObjectId: new Map([['attachment-1', new Map([
        ['details', navigationAction],
        ['approve', commandAction],
        ['inbox', storedAction],
      ])]]),
      onExecuteAction: jest.fn().mockResolvedValue(undefined),
    }

    const { rerender } = render(<MessageDetailObjectsSection {...props} canExecuteActions={false} />)

    expect(screen.getByRole('link', { name: 'details' }))
      .toHaveAttribute('href', '/backend/example/records/record-1')
    expect(screen.queryByRole('button', { name: 'approve' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'inbox' })).not.toBeInTheDocument()

    rerender(<MessageDetailObjectsSection {...props} canExecuteActions />)
    expect(screen.getByRole('link', { name: 'inbox' })).toHaveAttribute('href', '/backend/messages')
    fireEvent.click(screen.getByRole('button', { name: 'approve' }))
    await waitFor(() => expect(props.onExecuteAction).toHaveBeenCalledWith(commandAction, { id: 'record-1' }))
  })
})
