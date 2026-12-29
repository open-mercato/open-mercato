import { tmpdir } from 'node:os'
import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
  buildAllowlistedCliEnv,
  DEFAULT_OCR_PAGE_TIMEOUT_MS,
  DEFAULT_OCR_PROMPT,
  DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES,
  defineOcrProvider,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  runSandboxedOcrCli,
  validateCliIdentifier,
  validateOcrImageInput,
  isolatedOcrImagePath,
  withPrivateOcrTempImage,
} from '@open-mercato/shared/lib/ocr/provider'

export const ANTIGRAVITY_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export const ANTIGRAVITY_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

const antigravitySettingsSchema = z.object({
  binary: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !/[\0\r\n]/.test(v), 'invalid agy binary path')
    .default('agy'),
  model: z.string().trim().min(1).optional(),
  effort: z.enum(ANTIGRAVITY_EFFORT_LEVELS).optional(),
  prompt: z.string().trim().min(1).optional(),
  timeoutMs: z.coerce.number().int().positive().max(300_000).default(DEFAULT_OCR_PAGE_TIMEOUT_MS),
  maxOutputBytes: z.coerce.number().int().positive().max(8 * 1024 * 1024).default(DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES),
})

export type AntigravityOcrSettings = z.infer<typeof antigravitySettingsSchema>

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/antigravity',
  edition: 'enterprise',
  label: 'Antigravity CLI OCR',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: ANTIGRAVITY_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: antigravitySettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/antigravity', host)
    const validatedModel = settings.model ? validateCliIdentifier(settings.model, 'model') : undefined
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const cliEnv = buildAllowlistedCliEnv([
      'GOOGLE_GENERATIVE_AI_API_KEY',
    ])

    return {
      id: 'open-mercato/antigravity',
      label: validatedModel ? `Antigravity CLI (${validatedModel})` : 'Antigravity CLI',
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: ANTIGRAVITY_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal, deadlineMs }) {
        await runSandboxedOcrCli({
          binary: settings.binary,
          args: ['--help'],
          cwd: tmpdir(),
          isolation: {},
          env: cliEnv,
          signal,
          timeoutMs: deadlineMs,
          maxOutputBytes: 64 * 1024,
          providerLabel: 'Antigravity CLI',
        })
      },

      async recognizePage(input) {
        validateOcrImageInput(input, ANTIGRAVITY_OCR_SUPPORTED_MEDIA_TYPES)
        return withPrivateOcrTempImage(input.image, input.mediaType, async ({ tempDir, imagePath }) => {
          const fullPrompt = `Inspect the image at ${isolatedOcrImagePath(imagePath)} and output only the transcribed text.\n\n${prompt}`
          const args = [
            '--output-format',
            'text',
            '--disable-slash-commands',
            '--sandbox',
            ...(validatedModel ? ['--model', validatedModel] : []),
            ...(settings.effort ? ['--effort', settings.effort] : []),
            `--print=${fullPrompt}`,
          ]
          const result = await runSandboxedOcrCli({
            binary: settings.binary,
            args,
            cwd: tempDir,
            isolation: { imagePath },
            env: cliEnv,
            signal: input.signal,
            timeoutMs: settings.timeoutMs,
            maxOutputBytes: settings.maxOutputBytes,
            providerLabel: 'Antigravity CLI',
          })
          return { text: normalizeRecognizedText(result.stdout, input.maxOutputChars) }
        })
      },
    }
  },
})

export default ocrProvider
