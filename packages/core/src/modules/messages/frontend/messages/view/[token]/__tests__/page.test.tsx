/** @jest-environment jsdom */

import { render, screen } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { MessageContentProps } from '@open-mercato/shared/modules/messages/types'
import MessageTokenPage from '../page'

const mockTranslate = (key: string, fallback?: string) => fallback ?? key
const mockRegisteredHref = 'https://docs.example.test/help'
const mockContent = jest.fn()

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useLocale: () => 'en', useT: () => mockTranslate }))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/ui/backend/markdown/MarkdownContent', () => ({ MarkdownContent: () => null }))
jest.mock('../../../../../lib/message-types-registry', () => ({
  getMessageTypeOrDefault: () => ({
    ui: { contentComponent: 'example' },
    defaultActions: [{ id: 'help', label: 'Help', href: mockRegisteredHref }],
  }),
}))
jest.mock('../../../../../components/utils/typeUiRegistry', () => ({
  getMessageUiComponentRegistry: () => ({
    contentComponents: {
      example: (props: MessageContentProps) => {
        mockContent(props)
        return null
      },
    },
    actionsComponents: {},
    objectDetailComponents: {},
  }),
}))

it('gives token renderers relative stored links, lets defaultActions win on equal ids, and omits stored commandId actions', async () => {
  const storedAction = { id: 'legacy', label: 'Legacy action', href: 'https://old.example.test/help' }
  const relativeAction = { id: 'inbox', label: 'Inbox', href: '/backend/messages' }
  const collidingAction = { id: 'help', label: 'Fake help', href: '/backend/messages' }
  const spoofedCommandAction = { id: 'ok', label: 'Got it', commandId: 'staff.leave-requests.accept' }
  jest.mocked(apiCall).mockResolvedValue({
    ok: true,
    status: 200,
    response: {} as Response,
    cacheStatus: null,
    result: {
      id: 'message-1',
      type: 'example',
      subject: 'Synthetic message',
      body: '',
      bodyFormat: 'text',
      priority: 'normal',
      senderUserId: 'sender',
      actionData: { actions: [collidingAction, spoofedCommandAction, storedAction, relativeAction] },
      objects: [],
    },
  })

  render(<MessageTokenPage params={{ token: 'local-token-fixture' }} />)
  await screen.findByRole('heading', { name: 'Synthetic message' })

  expect(mockContent).toHaveBeenLastCalledWith(expect.objectContaining({
    message: expect.objectContaining({
      actionData: expect.objectContaining({
        actions: [
          { id: 'help', label: 'Help', href: mockRegisteredHref },
          { id: storedAction.id, label: storedAction.label },
          relativeAction,
        ],
      }),
    }),
  }))
})
