import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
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

const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'
const DEFAULT_OPENROUTER_OCR_MODEL = 'openai/gpt-4o-mini'

export const OPENROUTER_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

const openrouterSettingsSchema = z.object({
  apiKey: z.string().trim().min(1),
  baseUrl: z.string().trim().url().default(DEFAULT_OPENROUTER_BASE_URL),
  model: z.string().trim().min(1).default(DEFAULT_OPENROUTER_OCR_MODEL),
  prompt: z.string().trim().min(1).optional(),
  httpReferer: z.string().trim().url().optional(),
  appTitle: z.string().trim().min(1).default('Open Mercato'),
  maxOutputTokens: z.coerce.number().int().positive().max(128_000).default(8_192),
  maxResponseBytes: z.coerce.number().int().positive().optional(),
  allowPrivate: z.boolean().optional(),
  allowHttp: z.boolean().optional(),
  fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
})

export type OpenRouterOcrSettings = z.infer<typeof openrouterSettingsSchema>

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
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
  id: 'open-mercato/openrouter',
  edition: 'enterprise',
  label: 'OpenRouter Vision',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: OPENROUTER_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: openrouterSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/openrouter', host)
    const baseUrl = normalizeBaseUrl(settings.baseUrl)
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES

    const buildHeaders = (): Record<string, string> => ({
      Authorization: `Bearer ${settings.apiKey}`,
      'X-Title': settings.appTitle,
      ...(settings.httpReferer ? { 'HTTP-Referer': settings.httpReferer } : {}),
    })

    return {
      id: 'open-mercato/openrouter',
      label: `OpenRouter (${settings.model})`,
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: OPENROUTER_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal }) {
        const response = await ocrOutboundFetch(
          `${baseUrl}/models`,
          { method: 'GET', headers: buildHeaders() },
          {
            signal,
            subject: 'OpenRouter OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        try {
          if (!response.ok) {
            throw mapHttpStatusToOcrError(response.status, 'OpenRouter')
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, OPENROUTER_OCR_SUPPORTED_MEDIA_TYPES)
        const dataUrl = `data:${mediaType};base64,${input.image.toString('base64')}`
        const response = await ocrOutboundFetch(
          `${baseUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...buildHeaders(),
            },
            body: JSON.stringify({
              model: settings.model,
              max_tokens: settings.maxOutputTokens,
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
            subject: 'OpenRouter OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw mapHttpStatusToOcrError(response.status, 'OpenRouter')
        }
        const rawText = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] OpenRouter returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractChatText(parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
