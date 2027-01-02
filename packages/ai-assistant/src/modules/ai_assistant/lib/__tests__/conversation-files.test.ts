/** @jest-environment node */

import { aiChatConversationImportSchema, aiChatMessageAppendSchema } from '../../data/validators'
import type { AiChatMessage } from '../../data/entities'
import { isAllowedChatFilePreview, MAX_CHAT_INLINE_PREVIEW_CHARS } from '../conversation-files'
import { serializeAiChatMessage } from '../conversation-storage'

const attachmentId = '00000000-0000-4000-8000-000000000001'
const inlineImage = 'data:image/png;base64,iVBORw0KGgo='
const file = { id: attachmentId, name: 'photo.png', mimeType: 'image/png', size: 12 }

const allowed = [
  inlineImage,
  'data:image/jpeg;base64,/9j/4AAQ',
  'data:image/gif;base64,R0lGODlh',
  'data:image/webp;base64,UklGRg==',
  `/api/attachments/image/${attachmentId}`,
  `/api/attachments/image/${attachmentId}?width=320&height=320&cropType=contain`,
  `/api/attachments/image/${attachmentId}/product-photo.png?width=320`,
  `/api/attachments/file/${attachmentId}?download=1`,
]

const refused = [
  'https://images.example.com/photo.png',
  'http://localhost/api/attachments/image/1',
  '//images.example.com/photo.png',
  '/\\images.example.com/photo.png',
  ' https://images.example.com/photo.png',
  '/images/photo.png',
  '/api/attachments/library',
  '/api/attachments/image/../other',
  '/api/attachments/image/%2e%2e/other',
  'data:image/svg+xml;base64,PHN2Zy8+',
  'data:image/svg+xml,<svg/>',
  'data:text/html;base64,PGI+',
  'data:image/png,raw',
  'blob:http://localhost/photo',
  'javascript:void(0)',
  `data:image/png;base64,${'A'.repeat(MAX_CHAT_INLINE_PREVIEW_CHARS)}`,
  '',
  null,
  { href: 'https://images.example.com/photo.png' },
]

function importFile(entry: Record<string, unknown>) {
  const parsed = aiChatConversationImportSchema.parse({
    conversation: { conversationId: 'conv-1', agentId: 'catalog.assistant' },
    messages: [{ role: 'user', content: 'Imported message', files: [entry] }],
  })
  expect(parsed.messages[0].content).toBe('Imported message')
  return parsed.messages[0].files?.[0]
}

function readStoredFile(entry: Record<string, unknown>) {
  const serialized = serializeAiChatMessage({
    id: 'msg-1',
    role: 'user',
    content: 'Stored message',
    filesMetadata: [entry],
    createdAt: new Date('2026-06-01T10:00:00.000Z'),
  } as AiChatMessage)
  expect(serialized.content).toBe('Stored message')
  return serialized.files[0]
}

describe('chat file previews', () => {
  it.each(allowed)('keeps an inline raster image or an own attachment URL (%#)', (previewUrl) => {
    expect(isAllowedChatFilePreview(previewUrl)).toBe(true)
    expect(importFile({ ...file, previewUrl })).toEqual({ ...file, previewUrl })
    expect(readStoredFile({ ...file, previewUrl })).toEqual({ ...file, previewUrl })
  })

  it.each(refused)('drops any other preview and keeps the file (%#)', (previewUrl) => {
    expect(isAllowedChatFilePreview(previewUrl)).toBe(false)
    expect(importFile({ ...file, previewUrl })).toEqual(file)
    expect(readStoredFile({ ...file, previewUrl })).toEqual(file)
  })

  it.each(['previewUrl', 'thumbnailUrl', 'url', 'previewDataUrl', 'src'])('applies to the %s field', (field) => {
    const remote = 'https://images.example.com/photo.png'
    expect(importFile({ ...file, [field]: remote })).toEqual(file)
    expect(readStoredFile({ ...file, [field]: remote })).toEqual(file)
    expect(importFile({ ...file, [field]: inlineImage })).toEqual({ ...file, [field]: inlineImage })
  })

  it('applies to messages that are appended one by one', () => {
    const message = aiChatMessageAppendSchema.parse({
      role: 'user',
      content: 'Appended message',
      files: [{ ...file, url: 'https://images.example.com/photo.png' }],
    })
    expect(message.files).toEqual([file])
  })

  it('leaves entries without previews unchanged', () => {
    expect(importFile({ ...file, note: 'Front view' })).toEqual({ ...file, note: 'Front view' })
    expect(readStoredFile(file)).toEqual(file)
  })
})
