/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { MessageComposer } from '../MessageComposer'
import { useBackendChromePolicy } from '../../BackendChromeProvider'
import { apiCall, withScopedApiRequestHeaders } from '../../utils/apiCall'
import { flash } from '../../FlashMessages'

jest.mock('../../utils/apiCall', () => ({
  apiCall: jest.fn(),
  withScopedApiRequestHeaders: jest.fn((_headers: Record<string, string>, run: () => unknown) => run()),
}))

jest.mock('../../FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('../../BackendChromeProvider', () => ({
  ...jest.requireActual('../../BackendChromeProvider'),
  useBackendChromePolicy: jest.fn(),
}))

jest.mock('../../confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: jest.fn(),
    ConfirmDialogElement: null,
  }),
}))

jest.mock('../../detail/AttachmentsSection', () => ({
  AttachmentsSection: () => null,
}))

jest.mock('../../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false }),
}))

jest.mock('../../injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], isLoading: false }),
  useInjectionSpotEvents: () => ({ triggerEvent: jest.fn(async () => ({ ok: true })) }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))

describe('MessageComposer ExternalEmailsInput (#15024)', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(useBackendChromePolicy).mockReturnValue({ state: 'ready' })
    ;(withScopedApiRequestHeaders as jest.Mock).mockImplementation(
      (_headers: Record<string, string>, run: () => unknown) => run(),
    )
    ;(apiCall as jest.Mock).mockImplementation((url: string, options?: { method?: string }) => {
      if (url.startsWith('/api/messages/types')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            items: [{
              type: 'default',
              module: 'messages',
              labelKey: 'messages.types.default',
              icon: 'mail',
              allowReply: true,
              allowForward: true,
            }],
          },
          response: { status: 200 },
        })
      }
      if (url === '/api/messages' && options?.method === 'POST') {
        return Promise.resolve({
          ok: true,
          status: 201,
          result: { id: 'msg-1' },
          response: { status: 201 },
        })
      }
      return Promise.resolve({ ok: true, status: 200, result: { items: [] }, response: { status: 200 } })
    })
  })

  function getPostMessageCalls() {
    return (apiCall as jest.Mock).mock.calls.filter(
      ([url, options]) => url === '/api/messages' && options?.method === 'POST',
    )
  }

  async function openPublicCompose() {
    renderWithProviders(
      <MessageComposer
        inline
        variant="compose"
        scheduling={{ available: true, maxDays: 30 }}
      />,
      { dict: {} },
    )
    await waitFor(() => {
      expect((apiCall as jest.Mock).mock.calls.some(([url]) => url === '/api/messages/types')).toBe(true)
    })
    fireEvent.click(screen.getByRole('radio', { name: 'Public' }))
    const toInput = screen.getByPlaceholderText('Type an email address and press Enter') as HTMLInputElement
    const subjectInput = screen.getByLabelText('Subject')
    const bodyInput = screen.getByPlaceholderText('Write your message...')
    const sendButton = screen.getByRole('button', { name: 'Send' })
    return { toInput, subjectInput, bodyInput, sendButton }
  }

  it('keeps an invalid email visible on Enter, blocks Send with uncommitted invalid text, and sends once fixed', async () => {
    const { toInput, subjectInput, bodyInput, sendButton } = await openPublicCompose()

    fireEvent.change(toInput, { target: { value: 'klient1@example.com' } })
    fireEvent.keyDown(toInput, { key: 'Enter' })
    expect(screen.getByText('klient1@example.com')).toBeInTheDocument()
    expect(screen.getByText('1 / 50')).toBeInTheDocument()
    expect(toInput).toHaveValue('')

    fireEvent.change(toInput, { target: { value: 'jan.kowalski@firma' } })
    fireEvent.keyDown(toInput, { key: 'Enter' })
    expect(toInput).toHaveValue('jan.kowalski@firma')
    expect(toInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email address: jan.kowalski@firma')

    fireEvent.change(subjectInput, { target: { value: 'Offer' } })
    fireEvent.change(bodyInput, { target: { value: 'Please review.' } })

    // Re-enter uncommitted invalid text without pressing Enter and try Send + Ctrl+Enter + Send later + Save draft
    fireEvent.change(toInput, { target: { value: 'jan.kowalski@firma' } })
    fireEvent.click(sendButton)

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid email address: jan.kowalski@firma')
    })
    expect(toInput).toHaveValue('jan.kowalski@firma')
    expect(getPostMessageCalls()).toHaveLength(0)
    expect(flash).toHaveBeenCalledWith('Invalid email address: jan.kowalski@firma', 'error')

    fireEvent.keyDown(toInput, { key: 'Enter', ctrlKey: true })
    expect(getPostMessageCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    expect(getPostMessageCalls()).toHaveLength(0)

    fireEvent.click(screen.getByRole('button', { name: 'Send later…' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // Fix the invalid address and send
    fireEvent.change(toInput, { target: { value: 'jan.kowalski@firma.pl' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.keyDown(toInput, { key: 'Enter' })
    expect(screen.getByText('jan.kowalski@firma.pl')).toBeInTheDocument()
    expect(screen.getByText('2 / 50')).toBeInTheDocument()

    fireEvent.click(sendButton)

    await waitFor(() => {
      expect(getPostMessageCalls()).toHaveLength(1)
    })
    const payload = JSON.parse(getPostMessageCalls()[0][1].body) as { externalEmails: string[] }
    expect(payload.externalEmails).toEqual(['klient1@example.com', 'jan.kowalski@firma.pl'])
  })

  it('keeps overflow addresses above 50 visible with a localized error and allows Send after clearing them', async () => {
    const { toInput, subjectInput, bodyInput, sendButton } = await openPublicCompose()

    const fiftyTwo = Array.from({ length: 52 }, (_, index) => `recipient${index + 1}@example.com`).join(', ')
    fireEvent.paste(toInput, {
      clipboardData: {
        getData: () => fiftyTwo,
      },
    })

    expect(screen.getByText('50 / 50')).toBeInTheDocument()
    expect(toInput).toHaveValue('recipient51@example.com, recipient52@example.com')
    expect(toInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'You can add up to 50 recipients. Not added: recipient51@example.com, recipient52@example.com',
    )

    fireEvent.change(subjectInput, { target: { value: 'Bulk update' } })
    fireEvent.change(bodyInput, { target: { value: 'Hello all.' } })
    fireEvent.click(sendButton)

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith(
        'You can add up to 50 recipients. Not added: recipient51@example.com, recipient52@example.com',
        'error',
      )
    })
    expect(getPostMessageCalls()).toHaveLength(0)

    // Clear rejected addresses from input -> error clears and Send succeeds with 50 recipients
    fireEvent.change(toInput, { target: { value: '' } })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    fireEvent.click(sendButton)

    await waitFor(() => {
      expect(getPostMessageCalls()).toHaveLength(1)
    })
    const payload = JSON.parse(getPostMessageCalls()[0][1].body) as { externalEmails: string[] }
    expect(payload.externalEmails).toHaveLength(50)
    expect(payload.externalEmails[0]).toBe('recipient1@example.com')
    expect(payload.externalEmails[49]).toBe('recipient50@example.com')
  })

  it('commits a valid uncommitted address when submitting via Ctrl+Enter', async () => {
    const { toInput, subjectInput, bodyInput } = await openPublicCompose()

    fireEvent.change(toInput, { target: { value: 'klient1@example.com' } })
    fireEvent.keyDown(toInput, { key: 'Enter' })
    fireEvent.change(subjectInput, { target: { value: 'Shortcut send' } })
    fireEvent.change(bodyInput, { target: { value: 'Sending via Ctrl+Enter.' } })
    fireEvent.change(toInput, { target: { value: 'klient2@example.com' } })
    fireEvent.keyDown(toInput, { key: 'Enter', ctrlKey: true })

    await waitFor(() => {
      expect(getPostMessageCalls()).toHaveLength(1)
    })
    const payload = JSON.parse(getPostMessageCalls()[0][1].body) as { externalEmails: string[] }
    expect(payload.externalEmails).toEqual(['klient1@example.com', 'klient2@example.com'])
  })

  it('blocks Reply all when an invalid external address is present', async () => {
    ;(apiCall as jest.Mock).mockImplementation((url: string, options?: { method?: string }) => {
      if (url === '/api/messages/msg-public') {
        return Promise.resolve({
          ok: true,
          status: 200,
          result: {
            visibility: 'public',
            externalEmail: 'sender@example.com',
            externalParticipants: [{ role: 'to', email: 'other@example.com' }],
          },
          response: { status: 200 },
        })
      }
      if (url === '/api/messages/msg-public/reply' && options?.method === 'POST') {
        return Promise.resolve({ ok: true, status: 201, result: { id: 'reply-1' }, response: { status: 201 } })
      }
      return Promise.resolve({ ok: true, status: 200, result: { items: [] }, response: { status: 200 } })
    })

    renderWithProviders(
      <MessageComposer inline variant="reply" messageId="msg-public" defaultValues={{ replyAll: true, body: 'Thanks!' }} />,
      { dict: {} },
    )

    const toInput = await screen.findByPlaceholderText('Type an email address and press Enter')
    fireEvent.change(toInput, { target: { value: 'jan.kowalski@firma' } })
    fireEvent.click(screen.getByRole('button', { name: 'Reply' }))

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Invalid email address: jan.kowalski@firma')
    })
    expect((apiCall as jest.Mock).mock.calls.filter(([url]) => url === '/api/messages/msg-public/reply')).toHaveLength(0)

    // Removing the chips and clearing invalid text keeps ExternalEmailsInput mounted in Reply all
    fireEvent.click(screen.getByRole('button', { name: 'Remove sender@example.com' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove other@example.com' }))
    fireEvent.change(toInput, { target: { value: '' } })
    expect(screen.getByPlaceholderText('Type an email address and press Enter')).toBeInTheDocument()
  })

  it('surfaces initial invalid/overflow defaultValues, clears errors on removal or visibility switch, and ignores IME Enter', async () => {
    const fiftyOne = Array.from({ length: 51 }, (_, index) => `init${index + 1}@example.com`)
    renderWithProviders(
      <MessageComposer
        inline
        variant="compose"
        defaultValues={{
          visibility: 'public',
          externalEmails: ['bad@nope', ...fiftyOne],
          subject: 'Initial draft',
          body: 'Body text',
        }}
      />,
      { dict: {} },
    )

    const toInput = await screen.findByPlaceholderText('Type an email address and press Enter')
    expect(screen.getByText('51 / 50')).toBeInTheDocument()
    expect(toInput).toHaveValue('init51@example.com')
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Invalid email address: bad@nope — You can add up to 50 recipients. Not added: init51@example.com',
    )

    // IME composition Enter must not commit
    fireEvent.change(toInput, { target: { value: 'composing' } })
    const composingEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    Object.defineProperty(composingEvent, 'isComposing', { value: true })
    toInput.dispatchEvent(composingEvent)
    expect(toInput).toHaveValue('composing')

    // Clearing input preserves the error for the committed invalid chip until removed
    fireEvent.change(toInput, { target: { value: '' } })
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email address: bad@nope')

    fireEvent.click(screen.getByRole('button', { name: 'Remove bad@nope' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('50 / 50')).toBeInTheDocument()

    // Switching visibility public -> internal clears any external email error and allows internal flow
    fireEvent.change(toInput, { target: { value: 'bad-again@firma' } })
    fireEvent.keyDown(toInput, { key: 'Enter' })
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid email address: bad-again@firma')

    fireEvent.click(screen.getByRole('radio', { name: 'Internal' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('clears empty-To error when saving a public draft', async () => {
    const { toInput, sendButton } = await openPublicCompose()

    fireEvent.click(sendButton)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Please enter a valid external email.')
    })
    expect(toInput).toHaveAttribute('aria-invalid', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => {
      expect(getPostMessageCalls()).toHaveLength(1)
    })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
