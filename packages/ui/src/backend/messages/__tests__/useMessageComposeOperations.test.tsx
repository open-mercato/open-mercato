/**
 * @jest-environment jsdom
 */

import { renderHook } from '@testing-library/react'
import { useComposeSendOperation, useComposeDraftOperation, useUpdateDraftOperation, useSendDraftOperation } from '../useMessageComposeOperations'
import type { MessageTypeItem } from '../message-composer.types'

const messageType: MessageTypeItem = {
  type: 'note',
  module: 'messages',
  labelKey: 'messages.types.note',
  icon: 'message',
  allowReply: true,
  allowForward: true,
}

const t = (_key: string, fallback: string) => fallback

function buildParams(overrides: Partial<Parameters<typeof useComposeSendOperation>[0]> = {}) {
  return {
    t,
    messageType: 'note',
    createableMessageTypes: [messageType],
    priority: 'normal' as const,
    visibility: 'internal' as const,
    externalEmail: '',
    recipientIds: ['user-1'],
    subject: 'Subject',
    body: 'Body',
    bodyFormat: 'text' as const,
    sendViaEmail: false,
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
<<<<<<< HEAD
=======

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
>>>>>>> 10ca0c56f9 (fix(security): group 13 approved backward-compatibility security hardening fixes (#12784))
