import { z } from 'zod'
import {
  DEFAULT_OCR_MAX_RESPONSE_BYTES,
  DEFAULT_OCR_PROMPT,
  defineOcrProvider,
  mapHttpStatusToOcrError,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  ocrOutboundFetch,
  OcrProviderError,
  readBoundedResponseText,
  validateOcrImageInput,
} from '@open-mercato/shared/lib/ocr/provider'

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_OPENAI_OCR_MODEL = 'gpt-4o'
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384

export const OPENAI_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

const openaiSettingsSchema = z.object({
  apiKey: z.string().trim().min(1),
  model: z.string().trim().min(1).optional(),
  prompt: z.string().trim().min(1).optional(),
  baseUrl: z.string().trim().url().optional(),
  maxOutputTokens: z.coerce.number().int().positive().max(128_000).optional(),
  maxResponseBytes: z.coerce.number().int().positive().optional(),
  allowPrivate: z.boolean().optional(),
  allowHttp: z.boolean().optional(),
  fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
})

export type OpenAiOcrSettings = z.infer<typeof openaiSettingsSchema>

function normalizeBaseUrl(raw?: string): string {
  return (raw || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '')
}

function extractChatText(payload: unknown): string {
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices
  const content = choices?.[0]?.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''))
      .join('')
  }
  return ''
}

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/openai',
  edition: 'oss',
  label: 'OpenAI Vision',
  processingLocation: 'external',
  acceptsPartitionModelOverride: true,
  supportedMediaTypes: OPENAI_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: openaiSettingsSchema,
  create(settings) {
    const baseUrl = normalizeBaseUrl(settings.baseUrl)
    const defaultModel = settings.model ?? DEFAULT_OPENAI_OCR_MODEL
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const maxOutputTokens = settings.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES

    return {
      id: 'open-mercato/openai',
      label: 'OpenAI Vision',
      processingLocation: 'external',
      acceptsPartitionModelOverride: true,
      supportedMediaTypes: OPENAI_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal }) {
        const response = await ocrOutboundFetch(
          `${baseUrl}/models`,
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${settings.apiKey}`,
            },
          },
          {
            signal,
            subject: 'OpenAI Vision OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        try {
          if (!response.ok) {
            throw mapHttpStatusToOcrError(response.status, 'OpenAI Vision')
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, OPENAI_OCR_SUPPORTED_MEDIA_TYPES)
        const model = input.modelOverride?.trim() || defaultModel
        const dataUrl = `data:${mediaType};base64,${input.image.toString('base64')}`
        const response = await ocrOutboundFetch(
          `${baseUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${settings.apiKey}`,
            },
            body: JSON.stringify({
              model,
              max_completion_tokens: maxOutputTokens,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'image_url', image_url: { url: dataUrl } },
                    { type: 'text', text: prompt },
                  ],
                },
              ],
            }),
          },
          {
            signal: input.signal,
            subject: 'OpenAI Vision OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw mapHttpStatusToOcrError(response.status, 'OpenAI Vision')
        }
        const rawText = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] OpenAI Vision returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractChatText(parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
