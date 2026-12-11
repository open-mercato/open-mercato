import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
  DEFAULT_OCR_MAX_RESPONSE_BYTES,
  DEFAULT_OCR_PROMPT,
  defineOcrProvider,
  isLoopbackUrl,
  mapHttpStatusToOcrError,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  ocrOutboundFetch,
  OcrProviderError,
  readBoundedResponseText,
  validateOcrImageInput,
} from '@open-mercato/shared/lib/ocr/provider'

const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'
const DEFAULT_OLLAMA_OCR_MODEL = 'qwen4:latest'

export const OLLAMA_OCR_DRIVERS = ['ollama-chat', 'ollama-generate', 'openai-compatible'] as const
export type OllamaOcrDriver = (typeof OLLAMA_OCR_DRIVERS)[number]

export const OLLAMA_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
] as const

const ollamaSettingsSchema = z.object({
  baseUrl: z.string().trim().url().default(DEFAULT_OLLAMA_BASE_URL),
  apiKey: z.string().trim().min(1).optional(),
  driver: z.enum(OLLAMA_OCR_DRIVERS).default('ollama-chat'),
  model: z.string().trim().min(1).default(DEFAULT_OLLAMA_OCR_MODEL),
  prompt: z.string().trim().min(1).optional(),
  think: z.boolean().default(false),
  keepAlive: z.string().trim().min(1).optional(),
  allowPrivateHosts: z.boolean().default(false),
  maxResponseBytes: z.coerce.number().int().positive().optional(),
  fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
})

export type OllamaOcrSettings = z.infer<typeof ollamaSettingsSchema>

function normalizeOllamaBaseUrl(raw: string): string {
  return raw
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/(?:v1|api)$/i, '')
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
}

function extractResponseText(driver: OllamaOcrDriver, payload: unknown): string {
  if (!payload || typeof payload !== 'object') return ''
  if (driver === 'ollama-chat') {
    const content = (payload as { message?: { content?: unknown } }).message?.content
    return typeof content === 'string' ? content : ''
  }
  if (driver === 'ollama-generate') {
    const response = (payload as { response?: unknown }).response
    return typeof response === 'string' ? response : ''
  }
  const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> }).choices
  const content = choices?.[0]?.message?.content
  return typeof content === 'string' ? content : ''
}

function modelMatches(installedName: string, requestedModel: string): boolean {
  const normInstalled = installedName.trim().toLowerCase()
  const normRequested = requestedModel.trim().toLowerCase()
  if (normInstalled === normRequested) return true
  if (!normRequested.includes(':') && normInstalled === `${normRequested}:latest`) return true
  return false
}

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/ollama',
  edition: 'enterprise',
  label: 'Ollama (Qwen / Open-Source VLM)',
  processingLocation: 'on-host',
  resolveProcessingLocation: (settings) => (isLoopbackUrl(settings.baseUrl) ? 'on-host' : 'external'),
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: OLLAMA_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: ollamaSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/ollama', host)
    const baseUrl = normalizeOllamaBaseUrl(settings.baseUrl)
    const loopback = isLoopbackUrl(baseUrl)
    const processingLocation = loopback ? 'on-host' : 'external'
    const allowPrivate = loopback || settings.allowPrivateHosts
    const allowHttp = loopback || settings.allowPrivateHosts
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES
    const authHeaders = buildAuthHeaders(settings.apiKey)

    return {
      id: 'open-mercato/ollama',
      label: `Ollama (${settings.model})`,
      processingLocation,
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: OLLAMA_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal }) {
        const probeUrl = settings.driver === 'openai-compatible'
          ? `${baseUrl}/v1/models`
          : `${baseUrl}/api/tags`
        const response = await ocrOutboundFetch(
          probeUrl,
          { method: 'GET', headers: authHeaders },
          {
            signal,
            subject: 'Ollama OCR',
            allowPrivate,
            allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        if (!response.ok) {
          throw mapHttpStatusToOcrError(response.status, 'Ollama')
        }
        const rawText = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch {
          return
        }
        if (settings.driver === 'openai-compatible') {
          const models = (parsed as { data?: Array<{ id?: string }> })?.data
          if (Array.isArray(models) && !models.some((m) => m.id && modelMatches(m.id, settings.model))) {
            throw new OcrProviderError('unavailable', `[ocr] Configured Ollama model "${settings.model}" is not available.`)
          }
        } else {
          const models = (parsed as { models?: Array<{ name?: string }> })?.models
          if (Array.isArray(models) && !models.some((m) => m.name && modelMatches(m.name, settings.model))) {
            throw new OcrProviderError('unavailable', `[ocr] Configured Ollama model "${settings.model}" is not installed on Ollama.`)
          }
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, OLLAMA_OCR_SUPPORTED_MEDIA_TYPES)
        const base64 = input.image.toString('base64')
        let endpoint: string
        let body: Record<string, unknown>

        if (settings.driver === 'ollama-chat') {
          endpoint = `${baseUrl}/api/chat`
          body = {
            model: settings.model,
            stream: false,
            think: settings.think,
            ...(settings.keepAlive ? { keep_alive: settings.keepAlive } : {}),
            messages: [
              {
                role: 'user',
                content: prompt,
                images: [base64],
              },
            ],
          }
        } else if (settings.driver === 'ollama-generate') {
          endpoint = `${baseUrl}/api/generate`
          body = {
            model: settings.model,
            prompt,
            images: [base64],
            stream: false,
            think: settings.think,
            ...(settings.keepAlive ? { keep_alive: settings.keepAlive } : {}),
          }
        } else {
          endpoint = `${baseUrl}/v1/chat/completions`
          body = {
            model: settings.model,
            stream: false,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: `data:${mediaType};base64,${base64}` } },
                  { type: 'text', text: prompt },
                ],
              },
            ],
          }
        }

        const response = await ocrOutboundFetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...authHeaders,
            },
            body: JSON.stringify(body),
          },
          {
            signal: input.signal,
            subject: 'Ollama OCR',
            allowPrivate,
            allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        if (!response.ok) {
          throw mapHttpStatusToOcrError(response.status, 'Ollama')
        }
        const rawText = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(rawText)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] Ollama returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractResponseText(settings.driver, parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
