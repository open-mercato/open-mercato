/**
 * @jest-environment jsdom
 */

import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { MainMessageHeader } from '../MainMessageHeader'
import { MessageHeader } from '../MessageHeader'
import type { MessageDetail } from '../../types'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/ui/backend/forms', () => ({
  FormHeader: ({ title, menuAriaLabel, menuActions, utilityActions }: {
    title?: ReactNode
    menuAriaLabel?: string
    menuActions: Array<{ id: string; label: string }>
    utilityActions?: ReactNode
  }) => (
    <div>
      {title}
      {utilityActions}
      {menuActions.length > 0 ? <button type="button" aria-label={menuAriaLabel} /> : null}
      {menuActions.map((action) => (
        <button key={action.id} type="button">
          {action.label}
        </button>
      ))}
    </div>
  ),
}))

function makeDetail(overrides: Partial<MessageDetail> = {}): MessageDetail {
  return {
    id: 'message-1',
    type: 'default',
    isDraft: false,
    canEditDraft: false,
    canArchive: true,
    isArchived: false,
    typeDefinition: {
      labelKey: 'messages.types.default',
      icon: 'mail',
      allowReply: true,
      allowForward: true,
    },
    senderUserId: 'user-1',
    senderName: 'Sender',
    senderEmail: 'sender@example.com',
    subject: 'Subject',
    body: 'Body',
    bodyFormat: 'text',
    priority: 'normal',
    sentAt: '2026-06-25T10:00:00.000Z',
    actionData: null,
    actionTaken: null,
    actionTakenAt: null,
    actionTakenByUserId: null,
    recipients: [],
    objects: [],
    thread: [],
    isRead: true,
    ...overrides,
  }
}

function renderHeader(detail: MessageDetail, { canCompose = true, canUseMessageActions = true } = {}) {
  render(
    <MessageHeader
      detail={detail}
      canCompose={canCompose}
      canUseMessageActions={canUseMessageActions}
      updatingState={false}
      isArchived={detail.isArchived}
      onReply={jest.fn()}
      onForward={jest.fn()}
      onEdit={jest.fn()}
      onToggleRead={jest.fn()}
      onToggleArchive={jest.fn()}
      onDelete={jest.fn()}
    />,
  )
}

describe('MessageHeader archive action', () => {
  it('hides message-level archive when the actor cannot archive the message', () => {
    renderHeader(makeDetail({ canArchive: false }))

    expect(screen.queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('shows message-level archive for recipient-visible messages', () => {
    renderHeader(makeDetail({ canArchive: true, isArchived: false }))

    expect(screen.getByRole('button', { name: 'Archive' })).toBeInTheDocument()
  })

  it('shows unarchive for archived recipient-visible messages', () => {
    renderHeader(makeDetail({ canArchive: true, isArchived: true }))

    expect(screen.getByRole('button', { name: 'Unarchive' })).toBeInTheDocument()
  })
})


describe('Message detail action permissions', () => {
  const readOnly = { canCompose: false, canUseMessageActions: false }

  it('does not show message mutation controls to a read-only recipient', () => {
    renderHeader(makeDetail(), readOnly)

    expect(screen.queryByRole('button', { name: 'Actions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument()
  })

  it('does not show edit for a draft owner without compose access', () => {
    renderHeader(makeDetail({ isDraft: true, canEditDraft: true }), { canCompose: false })

    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('only allows recipient-level read state controls for recipient-visible messages', () => {
    renderHeader(makeDetail({ canArchive: false }))

    expect(screen.queryByRole('button', { name: 'Mark unread' })).not.toBeInTheDocument()
  })

  function renderConversation(
    permissions: { canCompose: boolean; canUseMessageActions: boolean },
    priority: 'low' | 'normal' | 'high' | 'urgent' = 'normal',
  ) {
    render(
      <MainMessageHeader
        subject="Conversation subject"
        priority={priority}
        {...permissions}
        canReply
        canForwardAll
        conversationArchived={false}
        conversationAllUnread={false}
        onReply={jest.fn()}
        onForwardAll={jest.fn()}
        onToggleArchiveConversation={jest.fn()}
        onToggleReadConversation={jest.fn()}
        onDeleteConversation={jest.fn()}
      />,
    )
  }

  it('shows the conversation subject without a mutation menu for a read-only recipient', () => {
    renderConversation(readOnly)

    expect(screen.getByRole('heading', { level: 1, name: 'Conversation subject' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Conversation actions' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument()
  })

  it('uses only the subject as the h1 accessible name while keeping the priority badge accessible', () => {
    renderConversation(readOnly, 'high')

    const heading = screen.getByRole('heading', { level: 1, name: 'Conversation subject' })
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(heading).not.toHaveTextContent(/Priority/i)
    expect(heading.querySelector('[aria-label^="Priority:"]')).toBeNull()
    expect(heading.querySelector('div')).toBeNull()
    expect(screen.getByLabelText('Priority: High')).toBeVisible()
  })

  it('shows mailbox controls without compose actions for users with messages.view only', () => {
    renderConversation({ canCompose: false, canUseMessageActions: true })

    expect(screen.getByRole('button', { name: 'Archive conversation' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mark all unread' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Delete conversation' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reply' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Forward all' })).not.toBeInTheDocument()
  })

  it('keeps compose controls for participants with messages.compose only', () => {
    renderConversation({ canCompose: true, canUseMessageActions: false })

    expect(screen.getAllByRole('button', { name: 'Reply' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Forward all' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Archive conversation' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mark all unread' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete conversation' })).not.toBeInTheDocument()
  })
})
