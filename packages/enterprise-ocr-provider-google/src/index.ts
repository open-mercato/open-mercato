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

export const GOOGLE_OCR_MODES = ['cloud-vision', 'gemini-vision'] as const
export type GoogleOcrMode = (typeof GOOGLE_OCR_MODES)[number]

export const GOOGLE_CLOUD_VISION_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
] as const

export const GOOGLE_GEMINI_VISION_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

const DEFAULT_CLOUD_VISION_ENDPOINT = 'https://vision.googleapis.com'
const DEFAULT_GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com'
const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash'

const googleSettingsSchema = z
  .object({
    mode: z.enum(GOOGLE_OCR_MODES).optional(),
    apiKey: z.string().trim().min(1).optional(),
    cloudVisionApiKey: z.string().trim().min(1).optional(),
    geminiApiKey: z.string().trim().min(1).optional(),
    endpoint: z.string().trim().url().optional(),
    model: z.string().trim().min(1).default(DEFAULT_GEMINI_MODEL),
    languageHints: z.array(z.string().trim().min(1)).optional(),
    prompt: z.string().trim().min(1).optional(),
    maxResponseBytes: z.coerce.number().int().positive().optional(),
    allowPrivate: z.boolean().optional(),
    allowHttp: z.boolean().optional(),
    fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
  })
  .superRefine((data, ctx) => {
    const mode = resolveGoogleMode(data)
    const key = resolveGoogleApiKey(mode, data)
    if (!key) {
      ctx.addIssue({ code: 'custom', path: ['apiKey'], message: `Missing API key for Google OCR mode ${mode}.` })
    }
  })

export type GoogleOcrSettings = z.infer<typeof googleSettingsSchema>

function resolveGoogleMode(data: Partial<GoogleOcrSettings>): GoogleOcrMode {
  if (data.mode) return data.mode
  if (data.cloudVisionApiKey) return 'cloud-vision'
  return 'gemini-vision'
}

function resolveGoogleApiKey(mode: GoogleOcrMode, data: Partial<GoogleOcrSettings>): string | undefined {
  if (mode === 'cloud-vision') return data.cloudVisionApiKey ?? data.apiKey
  return data.geminiApiKey ?? data.apiKey
}

function stripTrailingSlash(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function extractCloudVisionText(payload: unknown): string {
  const first = (payload as {
    responses?: Array<{
      fullTextAnnotation?: { text?: unknown }
      textAnnotations?: Array<{ description?: unknown }>
      error?: { code?: number; message?: string }
    }>
  } | null)?.responses?.[0]
  if (first?.error) {
    throw new OcrProviderError('transient', `[ocr] Google Cloud Vision reported an annotation error (${first.error.code ?? 'unknown'}).`)
  }
  if (typeof first?.fullTextAnnotation?.text === 'string') return first.fullTextAnnotation.text
  if (typeof first?.textAnnotations?.[0]?.description === 'string') return first.textAnnotations[0].description
  return ''
}

function extractGeminiText(payload: unknown): string {
  const parts = (payload as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>
  } | null)?.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .filter((s) => s.length > 0)
    .join('\n')
}

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/google',
  edition: 'enterprise',
  label: 'Google OCR',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: GOOGLE_CLOUD_VISION_MEDIA_TYPES,
  settingsSchema: googleSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/google', host)
    const mode = resolveGoogleMode(settings)
    const apiKey = resolveGoogleApiKey(mode, settings)!
    const endpoint = stripTrailingSlash(
      settings.endpoint ?? (mode === 'cloud-vision' ? DEFAULT_CLOUD_VISION_ENDPOINT : DEFAULT_GEMINI_ENDPOINT),
    )
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES
    const supportedMediaTypes = mode === 'cloud-vision' ? GOOGLE_CLOUD_VISION_MEDIA_TYPES : GOOGLE_GEMINI_VISION_MEDIA_TYPES
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT

    const fetchOpts = (signal: AbortSignal) => ({
      signal,
      subject: `Google OCR (${mode})`,
      allowPrivate: settings.allowPrivate,
      allowHttp: settings.allowHttp,
      fetchImpl: settings.fetchImpl,
    })

    return {
      id: 'open-mercato/google',
      label: mode === 'cloud-vision' ? 'Google Cloud Vision OCR' : `Google Gemini Vision (${settings.model})`,
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes,

      async probe({ signal }) {
        if (mode === 'gemini-vision') {
          const response = await ocrOutboundFetch(
            `${endpoint}/v1beta/models/${encodeURIComponent(settings.model)}`,
            { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
            fetchOpts(signal),
          )
          try {
            if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Google Gemini Vision')
          } finally {
            await response.body?.cancel().catch(() => undefined)
          }
          return
        }
        // Cloud Vision has no lightweight GET models endpoint; validate API reachability via empty request check
        const response = await ocrOutboundFetch(
          `${endpoint}/v1/images:annotate`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
            },
            body: JSON.stringify({ requests: [] }),
          },
          fetchOpts(signal),
        )
        try {
          if (response.status === 401 || response.status === 403 || response.status === 404 || response.status >= 500) {
            throw mapHttpStatusToOcrError(response.status, 'Google Cloud Vision')
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, supportedMediaTypes)
        const base64 = input.image.toString('base64')

        if (mode === 'cloud-vision') {
          const response = await ocrOutboundFetch(
            `${endpoint}/v1/images:annotate`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': apiKey,
              },
              body: JSON.stringify({
                requests: [
                  {
                    image: { content: base64 },
                    features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
                    ...(settings.languageHints?.length
                      ? { imageContext: { languageHints: settings.languageHints } }
                      : {}),
                  },
                ],
              }),
            },
            fetchOpts(input.signal),
          )
          if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Google Cloud Vision')
          const raw = await readBoundedResponseText(response, maxResponseBytes)
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch (error) {
            throw new OcrProviderError('transient', '[ocr] Google Cloud Vision returned invalid JSON.', { cause: error })
          }
          return { text: normalizeRecognizedText(extractCloudVisionText(parsed), input.maxOutputChars) }
        }

        // gemini-vision mode
        const response = await ocrOutboundFetch(
          `${endpoint}/v1beta/models/${encodeURIComponent(settings.model)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { inline_data: { mime_type: mediaType, data: base64 } },
                    { text: prompt },
                  ],
                },
              ],
            }),
          },
          fetchOpts(input.signal),
        )
        if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Google Gemini Vision')
        const raw = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] Google Gemini Vision returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractGeminiText(parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
