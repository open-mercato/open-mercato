import { tmpdir } from 'node:os'
import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
  buildAllowlistedCliEnv,
  DEFAULT_OCR_MAX_RESPONSE_BYTES,
  DEFAULT_OCR_PAGE_TIMEOUT_MS,
  DEFAULT_OCR_PROMPT,
  DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES,
  defineOcrProvider,
  mapHttpStatusToOcrError,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  ocrOutboundFetch,
  OcrProviderError,
  readBoundedResponseText,
  runSandboxedOcrCli,
  validateCliIdentifier,
  validateOcrImageInput,
  isolatedOcrImagePath,
  withPrivateOcrTempImage,
} from '@open-mercato/shared/lib/ocr/provider'

export const CLAUDE_OCR_MODES = ['api', 'cli'] as const
export type ClaudeOcrMode = (typeof CLAUDE_OCR_MODES)[number]

export const CLAUDE_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_CLAUDE_OCR_MODEL = 'claude-haiku-4-5'
const ANTHROPIC_API_VERSION = '2023-06-01'

const claudeSettingsSchema = z
  .object({
    mode: z.enum(CLAUDE_OCR_MODES).default('api'),
    apiKey: z.string().trim().min(1).optional(),
    baseUrl: z.string().trim().url().default(DEFAULT_ANTHROPIC_BASE_URL),
    model: z.string().trim().min(1).default(DEFAULT_CLAUDE_OCR_MODEL),
    prompt: z.string().trim().min(1).optional(),
    maxTokens: z.coerce.number().int().positive().max(64_000).default(4_096),
    binary: z
      .string()
      .trim()
      .min(1)
      .refine((v) => !/[\0\r\n]/.test(v), 'invalid claude binary path')
      .default('claude'),
    timeoutMs: z.coerce.number().int().positive().max(300_000).default(DEFAULT_OCR_PAGE_TIMEOUT_MS),
    maxOutputBytes: z.coerce.number().int().positive().max(8 * 1024 * 1024).default(DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES),
    maxResponseBytes: z.coerce.number().int().positive().optional(),
    allowPrivate: z.boolean().optional(),
    allowHttp: z.boolean().optional(),
    fetchImpl: z.custom<typeof fetch>((v) => typeof v === 'function').optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === 'api' && !data.apiKey) {
      ctx.addIssue({ code: 'custom', path: ['apiKey'], message: 'Missing ANTHROPIC_API_KEY for Claude API mode.' })
    }
  })

export type ClaudeOcrSettings = z.infer<typeof claudeSettingsSchema>

function normalizeAnthropicBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

function extractAnthropicText(payload: unknown): string {
  const content = (payload as { content?: Array<{ type?: unknown; text?: unknown }> } | null)?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block?.text === 'string')
    .map((block) => String(block.text))
    .join('\n')
}

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/claude',
  edition: 'enterprise',
  label: 'Anthropic Claude OCR',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: CLAUDE_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: claudeSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/claude', host)
    const baseUrl = normalizeAnthropicBaseUrl(settings.baseUrl)
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const maxResponseBytes = settings.maxResponseBytes ?? DEFAULT_OCR_MAX_RESPONSE_BYTES
    const validatedCliModel = settings.mode === 'cli' ? validateCliIdentifier(settings.model, 'model') : settings.model
    const cliEnv = buildAllowlistedCliEnv(
      ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'],
      {
        ...(settings.apiKey ? { ANTHROPIC_API_KEY: settings.apiKey } : {}),
        ...(settings.baseUrl !== DEFAULT_ANTHROPIC_BASE_URL ? { ANTHROPIC_BASE_URL: baseUrl } : {}),
      },
    )

    return {
      id: 'open-mercato/claude',
      label: settings.mode === 'cli' ? 'Anthropic Claude CLI' : `Anthropic Claude (${settings.model})`,
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: CLAUDE_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal, deadlineMs }) {
        if (settings.mode === 'cli') {
          await runSandboxedOcrCli({
            binary: settings.binary,
            args: ['--version'],
            cwd: tmpdir(),
            isolation: { requiresProc: true },
            env: cliEnv,
            signal,
            timeoutMs: deadlineMs,
            maxOutputBytes: 32 * 1024,
            providerLabel: 'Claude CLI',
          })
          return
        }
        const response = await ocrOutboundFetch(
          `${baseUrl}/v1/models`,
          {
            method: 'GET',
            headers: {
              'x-api-key': settings.apiKey!,
              'anthropic-version': ANTHROPIC_API_VERSION,
            },
          },
          {
            signal,
            subject: 'Anthropic Claude OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        try {
          if (!response.ok) {
            throw mapHttpStatusToOcrError(response.status, 'Anthropic Claude')
          }
        } finally {
          await response.body?.cancel().catch(() => undefined)
        }
      },

      async recognizePage(input) {
        const mediaType = validateOcrImageInput(input, CLAUDE_OCR_SUPPORTED_MEDIA_TYPES)

        if (settings.mode === 'cli') {
          return withPrivateOcrTempImage(input.image, input.mediaType, async ({ tempDir, imagePath }) => {
            const inputPath = isolatedOcrImagePath(imagePath)
            const fullPrompt = `Read the image file at ${inputPath} and transcribe all visible text.\n\n${prompt}`
            const args = [
              '-p',
              '--bare',
              '--output-format',
              'text',
              '--tools',
              'Read',
              '--allowedTools',
              `Read(/${inputPath})`,
              '--disallowedTools',
              'Read(//proc/**)',
              'Read(//home/ocr/**)',
              '--strict-mcp-config',
              '--no-session-persistence',
              '--model',
              validatedCliModel,
              '--',
              fullPrompt,
            ]
            const result = await runSandboxedOcrCli({
              binary: settings.binary,
              args,
              cwd: tempDir,
              isolation: { imagePath, requiresProc: true },
              env: cliEnv,
              signal: input.signal,
              timeoutMs: settings.timeoutMs,
              maxOutputBytes: settings.maxOutputBytes,
              providerLabel: 'Claude CLI',
            })
            return { text: normalizeRecognizedText(result.stdout, input.maxOutputChars) }
          })
        }

        const response = await ocrOutboundFetch(
          `${baseUrl}/v1/messages`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': settings.apiKey!,
              'anthropic-version': ANTHROPIC_API_VERSION,
            },
            body: JSON.stringify({
              model: settings.model,
              max_tokens: settings.maxTokens,
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: mediaType,
                        data: input.image.toString('base64'),
                      },
                    },
                    { type: 'text', text: prompt },
                  ],
                },
              ],
            }),
          },
          {
            signal: input.signal,
            subject: 'Anthropic Claude OCR',
            allowPrivate: settings.allowPrivate,
            allowHttp: settings.allowHttp,
            fetchImpl: settings.fetchImpl,
          },
        )
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined)
          throw mapHttpStatusToOcrError(response.status, 'Anthropic Claude')
        }
        const raw = await readBoundedResponseText(response, maxResponseBytes)
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch (error) {
          throw new OcrProviderError('transient', '[ocr] Anthropic Claude returned invalid JSON.', { cause: error })
        }
        return { text: normalizeRecognizedText(extractAnthropicText(parsed), input.maxOutputChars) }
      },
    }
  },
})

export default ocrProvider
