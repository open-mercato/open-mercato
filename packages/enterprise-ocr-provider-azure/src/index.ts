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

export const AZURE_OCR_MODES = ['vision-read', 'document-intelligence', 'openai-vision'] as const
export type AzureOcrMode = (typeof AZURE_OCR_MODES)[number]

export const AZURE_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/bmp',
  'image/tiff',
  'image/gif',
] as const

const OPENAI_VISION_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const
const DEFAULT_VISION_API_VERSION = '2024-02-01'
const DEFAULT_DI_API_VERSION = '2024-11-30'
const DEFAULT_OPENAI_API_VERSION = '2024-10-21'
const DEFAULT_OPENAI_MODEL = 'gpt-4o'

const azureSettingsSchema = z
  .object({
    mode: z.enum(AZURE_OCR_MODES).optional(),
    endpoint: z.string().trim().url().optional(),
    apiKey: z.string().trim().min(1).optional(),
    apiVersion: z.string().trim().min(1).optional(),
    language: z.string().trim().min(1).optional(),
    deployment: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).optional(),
    pollIntervalMs: z.coerce.number().int().min(50).max(5_000).default(500),
    maxPollAttempts: z.coerce.number().int().min(1).max(300).default(60),
    maxOutputTokens: z.coerce.number().int().positive().max(128_000).default(8_192),
    maxResponseBytes: z.coerce.number().int().positive().optional(),
    // Mode-specific env fallbacks
    visionEndpoint: z.string().trim().url().optional(),
    visionApiKey: z.string().trim().min(1).optional(),
    documentIntelligenceEndpoint: z.string().trim().url().optional(),
    documentIntelligenceApiKey: z.string().trim().min(1).optional(),
    openaiBaseUrl: z.string().trim().url().optional(),
    openaiApiKey: z.string().trim().min(1).optional(),
    allowPrivate: z.boolean().optional(),
    allowHttp: z.boolean().optional(),
    fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
  })
  .superRefine((data, ctx) => {
    const resolvedMode = resolveAzureMode(data)
    if (!resolvedMode) {
      ctx.addIssue({ code: 'custom', path: ['mode'], message: 'Missing Azure OCR endpoint/mode configuration.' })
      return
    }
    const { endpoint, apiKey } = resolveModeCredentials(resolvedMode, data)
    if (!endpoint) {
      ctx.addIssue({ code: 'custom', path: ['endpoint'], message: `Missing endpoint for Azure mode ${resolvedMode}.` })
    }
    if (!apiKey) {
      ctx.addIssue({ code: 'custom', path: ['apiKey'], message: `Missing apiKey for Azure mode ${resolvedMode}.` })
    }
  })

export type AzureOcrSettings = z.infer<typeof azureSettingsSchema>

function resolveAzureMode(data: Partial<AzureOcrSettings>): AzureOcrMode | null {
  if (data.mode) return data.mode
  if (data.visionEndpoint || (data.endpoint && data.visionApiKey)) return 'vision-read'
  if (data.documentIntelligenceEndpoint || data.documentIntelligenceApiKey) return 'document-intelligence'
  if (data.openaiBaseUrl || data.openaiApiKey) return 'openai-vision'
  if (data.endpoint && data.apiKey) return 'vision-read'
  return null
}

function resolveModeCredentials(
  mode: AzureOcrMode,
  data: Partial<AzureOcrSettings>,
): { endpoint: string | undefined; apiKey: string | undefined } {
  if (mode === 'vision-read') {
    return {
      endpoint: data.visionEndpoint ?? data.endpoint,
      apiKey: data.visionApiKey ?? data.apiKey,
    }
  }
  if (mode === 'document-intelligence') {
    return {
      endpoint: data.documentIntelligenceEndpoint ?? data.endpoint,
      apiKey: data.documentIntelligenceApiKey ?? data.apiKey,
    }
  }
  return {
    endpoint: data.openaiBaseUrl ?? data.endpoint,
    apiKey: data.openaiApiKey ?? data.apiKey,
  }
}

function stripTrailingSlash(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function clampRetryAfterMs(headerVal: string | null, fallbackMs: number): number {
  if (!headerVal) return Math.min(5_000, Math.max(200, fallbackMs))
  const seconds = Number(headerVal)
  if (!Number.isFinite(seconds) || seconds <= 0) return Math.min(5_000, Math.max(200, fallbackMs))
  return Math.min(5_000, Math.max(200, Math.round(seconds * 1000)))
}

async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw new OcrProviderError('aborted', '[ocr] Azure Document Intelligence polling aborted.')
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new OcrProviderError('aborted', '[ocr] Azure Document Intelligence polling aborted.'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function extractVisionReadText(payload: unknown): string {
  const blocks = (payload as {
    readResult?: { blocks?: Array<{ lines?: Array<{ text?: unknown }> }> }
  } | null)?.readResult?.blocks
  if (!Array.isArray(blocks)) return ''
  const lines: string[] = []
  for (const block of blocks) {
    if (!Array.isArray(block?.lines)) continue
    for (const line of block.lines) {
      if (typeof line?.text === 'string' && line.text.trim().length > 0) {
        lines.push(line.text.trim())
      }
    }
  }
  return lines.join('\n')
}

function extractChatText(payload: unknown): string {
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices
  const content = choices?.[0]?.message?.content
  return typeof content === 'string' ? content : ''
}

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/azure',
  edition: 'enterprise',
  label: 'Microsoft Azure OCR',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: AZURE_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: azureSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/azure', host)
    const mode = resolveAzureMode(settings)!
    const creds = resolveModeCredentials(mode, settings)
    const endpoint = stripTrailingSlash(creds.endpoint!)
    const apiKey = creds.apiKey!
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES
    const supportedMediaTypes = mode === 'openai-vision' ? OPENAI_VISION_MEDIA_TYPES : AZURE_OCR_SUPPORTED_MEDIA_TYPES
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT

    const fetchOpts = (signal: AbortSignal) => ({
      signal,
      subject: `Microsoft Azure OCR (${mode})`,
      allowPrivate: settings.allowPrivate,
      allowHttp: settings.allowHttp,
      fetchImpl: settings.fetchImpl,
    })

    return {
      id: 'open-mercato/azure',
      label: `Microsoft Azure OCR (${mode})`,
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes,

      async probe({ signal }) {
        if (mode === 'openai-vision') {
          const isV1Base = /\/v1$/i.test(endpoint)
          const probeUrl = isV1Base
            ? `${endpoint}/models`
            : `${endpoint}/openai/models?api-version=${encodeURIComponent(settings.apiVersion ?? DEFAULT_OPENAI_API_VERSION)}`
          const response = await ocrOutboundFetch(
            probeUrl,
            { method: 'GET', headers: { 'api-key': apiKey } },
            fetchOpts(signal),
          )
          try {
            if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Microsoft Azure OpenAI')
          } finally {
            await response.body?.cancel().catch(() => undefined)
          }
          return
        }
        if (mode === 'document-intelligence') {
          const apiVersion = settings.apiVersion ?? DEFAULT_DI_API_VERSION
          const response = await ocrOutboundFetch(
            `${endpoint}/documentintelligence/info?api-version=${encodeURIComponent(apiVersion)}`,
            { method: 'GET', headers: { 'Ocp-Apim-Subscription-Key': apiKey } },
            fetchOpts(signal),
          )
          try {
            if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Microsoft Azure Document Intelligence')
          } finally {
            await response.body?.cancel().catch(() => undefined)
          }
          return
        }
        // vision-read: verify endpoint reachability and auth without sending an image
        const apiVersion = settings.apiVersion ?? DEFAULT_VISION_API_VERSION
        const response = await ocrOutboundFetch(
          `${endpoint}/computervision/imageanalysis:analyze?api-version=${encodeURIComponent(apiVersion)}&features=read`,
          { method: 'HEAD', headers: { 'Ocp-Apim-Subscription-Key': apiKey } },
          fetchOpts(signal),
        )
        try {
          if (response.status === 401 || response.status === 403 || response.status === 404 || response.status >= 500) {
            throw mapHttpStatusToOcrError(response.status, 'Microsoft Azure Vision')
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, supportedMediaTypes)

        if (mode === 'vision-read') {
          const apiVersion = settings.apiVersion ?? DEFAULT_VISION_API_VERSION
          const params = new URLSearchParams({ 'api-version': apiVersion, features: 'read' })
          if (settings.language) params.set('language', settings.language)
          const response = await ocrOutboundFetch(
            `${endpoint}/computervision/imageanalysis:analyze?${params.toString()}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/octet-stream',
                'Ocp-Apim-Subscription-Key': apiKey,
              },
              body: new Uint8Array(input.image),
            },
            fetchOpts(input.signal),
          )
          if (!response.ok) throw mapHttpStatusToOcrError(response.status, 'Microsoft Azure Vision')
          const raw = await readBoundedResponseText(response, maxResponseBytes)
          let parsed: unknown
          try {
            parsed = JSON.parse(raw)
          } catch (error) {
            throw new OcrProviderError('transient', '[ocr] Azure Vision returned invalid JSON.', { cause: error })
          }
          return { text: normalizeRecognizedText(extractVisionReadText(parsed), input.maxOutputChars) }
        }

        if (mode === 'document-intelligence') {
          const apiVersion = settings.apiVersion ?? DEFAULT_DI_API_VERSION
          const submitResponse = await ocrOutboundFetch(
            `${endpoint}/documentintelligence/documentModels/prebuilt-read:analyze?api-version=${encodeURIComponent(apiVersion)}`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Ocp-Apim-Subscription-Key': apiKey,
              },
              body: JSON.stringify({ base64Source: input.image.toString('base64') }),
            },
            fetchOpts(input.signal),
          )
          if (!submitResponse.ok) {
            throw mapHttpStatusToOcrError(submitResponse.status, 'Microsoft Azure Document Intelligence')
          }
          const operationLocation = submitResponse.headers.get('operation-location')
          if (!operationLocation) {
            throw new OcrProviderError(
              'transient',
              '[ocr] Azure Document Intelligence response is missing Operation-Location header.',
            )
          }
          let opUrl: URL
          const expectedOrigin = new URL(endpoint).origin
          try {
            opUrl = new URL(operationLocation)
          } catch {
            throw new OcrProviderError('transient', '[ocr] Azure Document Intelligence returned an invalid Operation-Location URL.')
          }
          if (opUrl.origin !== expectedOrigin) {
            throw new OcrProviderError(
              'invalid_settings',
              '[ocr] Azure Document Intelligence Operation-Location origin mismatch rejected.',
            )
          }

          for (let attempt = 0; attempt < settings.maxPollAttempts; attempt += 1) {
            const pollResponse = await ocrOutboundFetch(
              opUrl.toString(),
              { method: 'GET', headers: { 'Ocp-Apim-Subscription-Key': apiKey } },
              fetchOpts(input.signal),
            )
            if (!pollResponse.ok) {
              throw mapHttpStatusToOcrError(pollResponse.status, 'Microsoft Azure Document Intelligence')
            }
            const raw = await readBoundedResponseText(pollResponse, maxResponseBytes)
            let parsed: { status?: string; analyzeResult?: { content?: unknown } }
            try {
              parsed = JSON.parse(raw) as { status?: string; analyzeResult?: { content?: unknown } }
            } catch (error) {
              throw new OcrProviderError('transient', '[ocr] Azure Document Intelligence returned invalid JSON.', { cause: error })
            }
            const status = (parsed.status ?? '').toLowerCase()
            if (status === 'succeeded') {
              return { text: normalizeRecognizedText(parsed.analyzeResult?.content ?? '', input.maxOutputChars) }
            }
            if (status === 'failed' || status === 'canceled') {
              throw new OcrProviderError('transient', `[ocr] Azure Document Intelligence analysis ${status}.`)
            }
            const delayMs = clampRetryAfterMs(pollResponse.headers.get('retry-after'), settings.pollIntervalMs)
            await sleepWithSignal(delayMs, input.signal)
          }
          throw new OcrProviderError('timeout', '[ocr] Azure Document Intelligence analysis polling timed out.')
        }

        // openai-vision mode
        const model = settings.deployment ?? settings.model ?? DEFAULT_OPENAI_MODEL
        const isV1Base = /\/v1$/i.test(endpoint)
        const chatUrl = isV1Base
          ? `${endpoint}/chat/completions`
          : `${endpoint}/openai/deployments/${encodeURIComponent(model)}/chat/completions?api-version=${encodeURIComponent(settings.apiVersion ?? DEFAULT_OPENAI_API_VERSION)}`
        const dataUrl = `data:${mediaType};base64,${input.image.toString('base64')}`
        const response = await ocrOutboundFetch(
          chatUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'api-key': apiKey,
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              ...(isV1Base ? { model } : {}),
              max_completion_tokens: settings.maxOutputTokens,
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
          fetchOpts(input.signal),
        )
        if (!response.ok) {
          throw mapHttpStatusToOcrError(response.status, 'Microsoft Azure OpenAI')
        }
        const raw = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] Azure OpenAI returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractChatText(parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
