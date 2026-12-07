/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from '@testing-library/react'
import type { ObjectDetailProps } from '@open-mercato/shared/modules/messages/types'
import { DefaultMessageActions } from '../../../defaults/DefaultMessageActions'
import type { MessageAction, MessageDetail } from '../../types'
import { MessageDetailActionsSection } from '../actions-panel'
import { MessageDetailObjectsSection } from '../objects-panel'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => fallback ?? key,
}))

jest.mock('../../../utils/typeUiRegistry', () => ({
  getMessageUiComponentRegistry: () => ({
    objectDetailComponents: {
      'example:record': ({ actions, actionRequired, onAction, previewData }: ObjectDetailProps) => (
        <div>
          <p>{previewData?.title}</p>
          {actionRequired && <p>Action required</p>}
          {actions.map((action) => (
            <button key={action.id} type="button" onClick={() => void onAction(action.id)}>
              {action.labelKey}
            </button>
          ))}
        </div>
      ),
    },
  }),
}))

jest.mock('../../../../lib/message-objects-registry', () => ({
  getMessageObjectType: () => ({
    actions: [{ id: 'registered', labelKey: 'Registered object action' }],
  }),
}))

const messageAction = { id: 'open-inbox', label: 'Open inbox', href: '/backend/messages' } satisfies MessageAction
const objectAction = { id: 'object:object-1:open', label: 'Stored object action' } satisfies MessageAction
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
  objects: [{
    id: 'object-1',
    entityModule: 'example',
    entityType: 'record',
    entityId: 'record-1',
    actionRequired: true,
    actionType: 'open',
    actionLabel: 'Open record',
    preview: { title: 'Linked record' },
  }],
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

  it.each([
    { actions: new Map([['object-1', new Map([['open', objectAction]])]]), label: 'Stored object action' },
    { actions: new Map<string, Map<string, MessageAction>>(), label: 'Registered object action' },
  ])('keeps object details visible and gates $label', ({ actions, label }) => {
    const onExecuteAction = jest.fn()
    const props = { detail: messageDetail, objectActionsByObjectId: actions, onExecuteAction }
    const { rerender } = render(<MessageDetailObjectsSection {...props} canExecuteActions={false} />)

    expect(screen.getByText('Linked record')).toBeVisible()
    expect(screen.queryByText('Action required')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument()

    rerender(<MessageDetailObjectsSection {...props} canExecuteActions />)
    expect(screen.getByText('Action required')).toBeVisible()
    expect(screen.getByRole('button', { name: label })).toBeEnabled()
  })
})
