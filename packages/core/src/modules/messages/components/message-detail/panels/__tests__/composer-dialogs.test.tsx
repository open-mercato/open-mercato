/** @jest-environment jsdom */
import { render } from '@testing-library/react'
import { MessageDetailComposerDialogs } from '../composer-dialogs'
import type { MessageDetail } from '../../types'

const mockComposer = jest.fn()
jest.mock('@open-mercato/ui/backend/messages', () => ({
  MessageComposer: (props: unknown) => {
    mockComposer(props)
    return null
  },
}))
jest.mock('../../../useComposeSenderOptions', () => ({ useComposeSenderOptions: () => [] }))

it.each([null, 'internal', 'public'] as const)('preserves the stored draft visibility when opening the editor: %s', (visibility) => {
  const detail = {
    isDraft: true,
    canEditDraft: true,
    type: 'default',
    subject: 'Subject',
    body: 'Body',
    bodyFormat: 'text',
    priority: 'normal',
    recipients: [],
    visibility,
  } as MessageDetail
  mockComposer.mockClear()

  render(<MessageDetailComposerDialogs
    id="legacy-draft"
    detail={detail}
    attachments={[]}
    editOpen
    setEditOpen={() => undefined}
    onRefresh={async () => undefined}
  />)

  expect(mockComposer).toHaveBeenLastCalledWith(expect.objectContaining({
    defaultValues: expect.objectContaining({ visibility: visibility ?? undefined }),
  }))
})
