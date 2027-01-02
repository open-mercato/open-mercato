/**
 * @jest-environment jsdom
 */

import { renderHook } from '@testing-library/react'
import {
  buildReplyAllExternalEmails,
  commitExternalEmailTokens,
  formatExternalEmailsValidationError,
  isValidEmailAddress,
  MAX_EXTERNAL_EMAILS,
  useComposeDraftOperation,
  useComposeSendOperation,
  useReplySubmitOperation,
  useSendDraftOperation,
  useUpdateDraftOperation,
} from '../useMessageComposeOperations'
import type { MessageTypeItem } from '../message-composer.types'

const messageType: MessageTypeItem = {
  type: 'note',
  module: 'messages',
  labelKey: 'messages.types.note',
  icon: 'message',
  allowReply: true,
  allowForward: true,
}

const t = (_key: string, fallback: string, params?: Record<string, string | number>) => {
  if (!params) return fallback
  return fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? `{${name}}`))
}

function buildParams(overrides: Partial<Parameters<typeof useComposeSendOperation>[0]> = {}) {
  return {
    t,
    messageType: 'note',
    createableMessageTypes: [messageType],
    priority: 'normal' as const,
    visibility: 'internal' as const,
    externalEmail: '',
    externalEmails: [] as string[],
    sendSeparately: false,
    recipientIds: ['user-1'],
    subject: 'Subject',
    body: 'Body',
    bodyFormat: 'text' as const,
    sendViaEmail: false,
    senderChannelId: '',
    contextObject: null,
    defaultValues: undefined,
    contextActionOptions: [],
    normalizedRequiredActionMode: 'none' as const,
    shouldShowContextActions: false,
    contextActionRequired: false,
    contextActionType: '',
    ...overrides,
  }
}

describe('useComposeSendOperation payload sendViaEmail', () => {
  it('preserves an explicit false toggle for a public message', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(
        buildParams({ visibility: 'public', externalEmail: 'user@example.com', sendViaEmail: false }),
      ),
    )

    const request = result.current.buildRequest({ attachmentIds: [] })
    expect(request.payload.sendViaEmail).toBe(false)
  })

  it('preserves an explicit true toggle for a public message', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(
        buildParams({ visibility: 'public', externalEmail: 'user@example.com', sendViaEmail: true }),
      ),
    )

    const request = result.current.buildRequest({ attachmentIds: [] })
    expect(request.payload.sendViaEmail).toBe(true)
  })

  it('preserves the toggle for an internal message', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(buildParams({ visibility: 'internal', sendViaEmail: false })),
    )

    const request = result.current.buildRequest({ attachmentIds: [] })
    expect(request.payload.sendViaEmail).toBe(false)
  })
})

describe('useComposeSendOperation external addresses', () => {
  it('sends every external address and the send-separately flag for a public message', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(
        buildParams({
          visibility: 'public',
          externalEmail: 'a@example.com',
          externalEmails: ['a@example.com', 'b@example.com'],
          sendSeparately: true,
        }),
      ),
    )

    expect(result.current.validate()).toBeNull()
    const { payload } = result.current.buildRequest({ attachmentIds: [] })
    expect(payload.externalEmails).toEqual(['a@example.com', 'b@example.com'])
    expect(payload.sendSeparately).toBe(true)
    expect(payload).not.toHaveProperty('externalEmail')
  })

  it('rejects a public message without any valid external address', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(buildParams({ visibility: 'public', externalEmails: [] })),
    )

    expect(result.current.validate()).toBe('Please enter a valid external email.')
  })
})

describe('draft operations external addresses', () => {
  const publicDraft = {
    visibility: 'public' as const,
    externalEmail: 'a@example.com',
    externalEmails: ['a@example.com', 'b@example.com'],
    sendSeparately: true,
    senderChannelId: '',
  }

  it('saves a new draft with every address and the separate flag', () => {
    const { result } = renderHook(() => useComposeDraftOperation(buildParams(publicDraft)))

    const request = result.current.buildRequest({ attachmentIds: [] })
    expect(request).toMatchObject({ endpoint: '/api/messages', method: 'POST' })
    expect(request.payload).toMatchObject({ isDraft: true, externalEmails: ['a@example.com', 'b@example.com'], sendSeparately: true })
    expect(request.payload).not.toHaveProperty('externalEmail')
  })

  it('updates a saved draft with the replacement address set', () => {
    const { result } = renderHook(() => useUpdateDraftOperation({ ...buildParams(publicDraft), messageId: 'draft-1' }))

    const request = result.current.buildRequest({ attachmentIds: [] })
    expect(request).toMatchObject({ endpoint: '/api/messages/draft-1', method: 'PATCH' })
    expect(request.payload).toMatchObject({ externalEmails: ['a@example.com', 'b@example.com'], sendSeparately: true })
    expect(request.payload).not.toHaveProperty('isDraft')
  })

  it('sends an explicit clear when switching a saved mailbox draft to the platform sender', () => {
    const { result } = renderHook(() => useSendDraftOperation({
      ...buildParams({ ...publicDraft, defaultValues: { senderChannelId: 'mailbox-1' } }),
      messageId: 'draft-1',
    }))
    expect(result.current.buildRequest({ attachmentIds: [] }).payload).toMatchObject({ isDraft: false, senderChannelId: null })
  })

  it.each([
    ['save', useUpdateDraftOperation],
    ['send or schedule', useSendDraftOperation],
  ] as const)('clears the public audience and mailbox when switching to internal before %s', (_action, useOperation) => {
    const { result } = renderHook(() => useOperation({
      ...buildParams({
        visibility: 'internal',
        externalEmails: publicDraft.externalEmails,
        defaultValues: { visibility: 'public', senderChannelId: 'mailbox-1' },
        recipientIds: ['internal-user'],
        sendViaEmail: true,
      }),
      messageId: 'draft-1',
    }))
    expect(result.current.buildRequest({ attachmentIds: [] }).payload).toMatchObject({
      visibility: 'internal', externalEmails: [], senderChannelId: null, sendViaEmail: true,
      recipients: [{ userId: 'internal-user', type: 'to' }],
    })
  })

  it('sends a saved draft with every address and validates the whole list', () => {
    const { result } = renderHook(() => useSendDraftOperation({ ...buildParams(publicDraft), messageId: 'draft-1' }))

    expect(result.current.validate()).toBeNull()
    expect(result.current.buildRequest({ attachmentIds: [] }).payload).toMatchObject({
      isDraft: false,
      externalEmails: ['a@example.com', 'b@example.com'],
      sendSeparately: true,
    })

    const invalid = renderHook(() => useSendDraftOperation({
      ...buildParams({ ...publicDraft, externalEmails: ['a@example.com', 'not-an-address'] }),
      messageId: 'draft-1',
    }))
    expect(invalid.result.current.validate()).toBe('Invalid email address: not-an-address')
  })
})

describe('external email input parsing, validation, and limits (#15024)', () => {
  it('validates email addresses consistently with backend email rules', () => {
    expect(isValidEmailAddress('klient1@example.com')).toBe(true)
    expect(isValidEmailAddress('user+tag@sub.example.test')).toBe(true)
    expect(isValidEmailAddress('jan.kowalski@firma')).toBe(false)
    expect(isValidEmailAddress('a@b.c')).toBe(false)
    expect(isValidEmailAddress('.a@example.com')).toBe(false)
    expect(isValidEmailAddress('a..b@example.com')).toBe(false)
    expect(isValidEmailAddress("a'@example.com")).toBe(false)
    expect(isValidEmailAddress('a@x_y.com')).toBe(false)
  })

  it('keeps invalid addresses in remainingInput and reports them without dropping valid ones', () => {
    const result = commitExternalEmailTokens(['klient1@example.com'], 'jan.kowalski@firma')
    expect(result).toEqual({
      externalEmails: ['klient1@example.com'],
      remainingInput: 'jan.kowalski@firma',
      invalidAddresses: ['jan.kowalski@firma'],
      overflowAddresses: [],
    })
    expect(formatExternalEmailsValidationError(result, t)).toBe('Invalid email address: jan.kowalski@firma')
  })

  it('splits pasted lists, caps at 50 unique recipients, and reports rejected overflow addresses', () => {
    const fiftyTwo = Array.from({ length: 52 }, (_, index) => `user${index + 1}@example.com`).join(', ')
    const result = commitExternalEmailTokens([], fiftyTwo)

    expect(result.externalEmails).toHaveLength(MAX_EXTERNAL_EMAILS)
    expect(result.overflowAddresses).toEqual(['user51@example.com', 'user52@example.com'])
    expect(result.remainingInput).toBe('user51@example.com, user52@example.com')
    expect(formatExternalEmailsValidationError(result, t)).toBe(
      'You can add up to 50 recipients. Not added: user51@example.com, user52@example.com',
    )
  })

  it('truncates long rejected lists with a +N more summary', () => {
    const fiftyEight = Array.from({ length: 58 }, (_, index) => `u${index + 1}@example.com`).join('; ')
    const result = commitExternalEmailTokens([], fiftyEight)

    expect(result.externalEmails).toHaveLength(MAX_EXTERNAL_EMAILS)
    expect(result.overflowAddresses).toHaveLength(8)
    expect(formatExternalEmailsValidationError(result, t)).toBe(
      'You can add up to 50 recipients. Not added: u51@example.com, u52@example.com, u53@example.com, u54@example.com, u55@example.com (+3 more)',
    )
  })

  it('ignores case-insensitive duplicates at the 50-recipient cap instead of reporting overflow', () => {
    const existing = Array.from({ length: 50 }, (_, index) => `user${index + 1}@example.com`)
    const result = commitExternalEmailTokens(existing, 'USER1@example.com')

    expect(result.externalEmails).toHaveLength(50)
    expect(result.overflowAddresses).toEqual([])
    expect(result.remainingInput).toBe('')
  })

  it('blocks compose send, draft save, and reply-all when uncommitted input has an invalid or over-limit address', () => {
    const composeInvalid = renderHook(() =>
      useComposeSendOperation(buildParams({
        visibility: 'public',
        externalEmails: ['klient1@example.com'],
        externalEmailInput: 'jan.kowalski@firma',
      })),
    )
    expect(composeInvalid.result.current.validate()).toBe('Invalid email address: jan.kowalski@firma')

    const draftInvalid = renderHook(() =>
      useComposeDraftOperation(buildParams({
        visibility: 'public',
        externalEmails: ['klient1@example.com'],
        externalEmailInput: 'jan.kowalski@firma',
      })),
    )
    expect(draftInvalid.result.current.validate()).toBe('Invalid email address: jan.kowalski@firma')

    const fifty = Array.from({ length: 50 }, (_, index) => `user${index + 1}@example.com`)
    const composeOverflow = renderHook(() =>
      useComposeSendOperation(buildParams({
        visibility: 'public',
        externalEmails: fifty,
        externalEmailInput: 'user51@example.com',
      })),
    )
    expect(composeOverflow.result.current.validate()).toBe(
      'You can add up to 50 recipients. Not added: user51@example.com',
    )

    const replyInvalid = renderHook(() =>
      useReplySubmitOperation({
        t,
        messageId: 'msg-1',
        body: 'Thanks',
        bodyFormat: 'text',
        replyAll: true,
        recipientIds: [],
        sendViaEmail: true,
        externalEmails: ['klient1@example.com'],
        externalEmailInput: 'jan.kowalski@firma',
        sendSeparately: false,
      }),
    )
    expect(replyInvalid.result.current.validate()).toBe('Invalid email address: jan.kowalski@firma')
  })

  it('includes a valid uncommitted address in the compose payload so Ctrl+Enter never drops it', () => {
    const { result } = renderHook(() =>
      useComposeSendOperation(buildParams({
        visibility: 'public',
        externalEmails: ['klient1@example.com'],
        externalEmailInput: 'klient2@example.com',
      })),
    )
    expect(result.current.validate()).toBeNull()
    expect(result.current.buildRequest({ attachmentIds: [] }).payload.externalEmails).toEqual([
      'klient1@example.com',
      'klient2@example.com',
    ])
  })

  it('handles mixed invalid + overflow lists with em-dash separation and counts only valid chips toward max', () => {
    const fortyNineValid = Array.from({ length: 49 }, (_, index) => `valid${index + 1}@example.com`)
    const result = commitExternalEmailTokens(['bad@nope', ...fortyNineValid], 'valid50@example.com, valid51@example.com, also-bad')

    expect(result.externalEmails).toHaveLength(51) // 1 retained invalid chip + 50 valid chips
    expect(result.invalidAddresses).toEqual(['bad@nope', 'also-bad'])
    expect(result.overflowAddresses).toEqual(['valid51@example.com'])
    expect(result.remainingInput).toBe('also-bad, valid51@example.com')
    expect(formatExternalEmailsValidationError(result, t)).toBe(
      'Invalid email address: bad@nope, also-bad — You can add up to 50 recipients. Not added: valid51@example.com',
    )
  })

  it('blocks updateDraft and sendDraft when uncommitted input is invalid or over limit', () => {
    const updateInvalid = renderHook(() =>
      useUpdateDraftOperation({
        ...buildParams({
          visibility: 'public',
          externalEmails: ['klient1@example.com'],
          externalEmailInput: 'jan.kowalski@firma',
        }),
        messageId: 'draft-1',
      }),
    )
    expect(updateInvalid.result.current.validate()).toBe('Invalid email address: jan.kowalski@firma')

    const sendInvalid = renderHook(() =>
      useSendDraftOperation({
        ...buildParams({
          visibility: 'public',
          externalEmails: ['klient1@example.com'],
          externalEmailInput: 'jan.kowalski@firma',
        }),
        messageId: 'draft-1',
      }),
    )
    expect(sendInvalid.result.current.validate()).toBe('Invalid email address: jan.kowalski@firma')
  })
})

describe('reply-all external addresses', () => {
  const replyParams = {
    t,
    messageId: 'msg-1',
    body: 'Thanks',
    bodyFormat: 'text' as const,
    recipientIds: [] as string[],
    sendViaEmail: true,
    externalEmails: ['a@example.com', 'c@example.com'],
    sendSeparately: false,
  }

  it('posts the pre-filled addresses only for reply all', () => {
    const replyAll = renderHook(() => useReplySubmitOperation({ ...replyParams, replyAll: true }))
    expect(replyAll.result.current.buildRequest({ attachmentIds: [] }).payload).toMatchObject({
      replyAll: true,
      externalEmails: ['a@example.com', 'c@example.com'],
      sendSeparately: false,
    })

    const single = renderHook(() => useReplySubmitOperation({ ...replyParams, replyAll: false }))
    expect(single.result.current.buildRequest({ attachmentIds: [] }).payload).not.toHaveProperty('externalEmails')
  })

  it('pre-fills from the counterpart and to/cc participants, never bcc, without own mailboxes', () => {
    expect(buildReplyAllExternalEmails(
      {
        externalEmail: 'sender@example.com',
        externalParticipants: [
          { role: 'to', email: 'Me@Company.com' },
          { role: 'to', email: 'colleague@example.com' },
          { role: 'cc', email: 'SENDER@example.com' },
          { role: 'cc', email: 'cc@example.com' },
          { role: 'bcc', email: 'hidden@example.com' },
        ],
      },
      ['me@company.com'],
    )).toEqual(['sender@example.com', 'colleague@example.com', 'cc@example.com'])
  })

  it('returns nothing for a source without external addresses', () => {
    expect(buildReplyAllExternalEmails({ externalEmail: null, externalParticipants: null })).toEqual([])
  })
})

it('pairs selected mailbox attachments with their compose upload record', () => {
  const { result } = renderHook(() => useComposeSendOperation(buildParams({
    visibility: 'public',
    externalEmail: 'user@example.com',
    senderChannelId: 'mailbox-1',
    attachmentRecordId: 'messages-composer:session-1',
  })))

  expect(result.current.buildRequest({ attachmentIds: ['file-1'] }).payload).toMatchObject({
    senderChannelId: 'mailbox-1',
    attachmentRecordId: 'messages-composer:session-1',
    attachmentIds: ['file-1'],
  })
})


describe('existing draft visibility preservation', () => {
  it.each([
    ['compose draft', useComposeDraftOperation],
    ['update draft', useUpdateDraftOperation],
    ['send draft', useSendDraftOperation],
  ] as const)('omits unchanged unspecified visibility during %s', (_name, useOperation) => {
    const { result } = renderHook(() => useOperation({
      ...buildParams({ defaultValues: { visibility: undefined } }),
      messageId: 'legacy-draft',
    }))
    const request = result.current.buildRequest({ attachmentIds: [] })

    expect(request.method).toBe('PATCH')
    expect(JSON.parse(JSON.stringify(request.payload))).not.toHaveProperty('visibility')
    expect(request.payload.subject).toBe('Subject')
  })

  it.each(['internal', 'public'] as const)('retains explicit %s visibility', (visibility) => {
    const { result } = renderHook(() => useUpdateDraftOperation({
      ...buildParams({ visibility, defaultValues: { visibility } }),
      messageId: 'draft',
    }))

    expect(result.current.buildRequest({ attachmentIds: [] }).payload.visibility).toBe(visibility)
  })

  it('sends an intentional public visibility change on a legacy draft', () => {
    const { result } = renderHook(() => useUpdateDraftOperation({
      ...buildParams({ visibility: 'public', defaultValues: { visibility: undefined } }),
      messageId: 'legacy-draft',
    }))

    expect(result.current.buildRequest({ attachmentIds: [] }).payload.visibility).toBe('public')
  })

  it('keeps the normal visibility default when creating a new draft', () => {
    const { result } = renderHook(() => useComposeDraftOperation(
      buildParams({ defaultValues: { visibility: undefined } }),
    ))
    const request = result.current.buildRequest({ attachmentIds: [] })

    expect(request.method).toBe('POST')
    expect(request.payload.visibility).toBe('internal')
  })
})
