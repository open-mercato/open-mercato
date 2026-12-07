/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { DefaultMessageActions } from '../../../defaults/DefaultMessageActions'
import type { MessageAction, MessageDetail } from '../../types'
import { MessageDetailActionsSection } from '../actions-panel'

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
})
