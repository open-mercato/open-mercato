import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import {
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
  withPrivateOcrTempImage,
} from '@open-mercato/shared/lib/ocr/provider'

export const CODEX_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

const codexSettingsSchema = z.object({
  binary: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !/[\0\r\n]/.test(v), 'invalid codex binary path')
    .default('codex'),
  model: z.string().trim().min(1).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high']).optional(),
  prompt: z.string().trim().min(1).optional(),
  timeoutMs: z.coerce.number().int().positive().max(300_000).default(DEFAULT_OCR_PAGE_TIMEOUT_MS),
  maxOutputBytes: z.coerce.number().int().positive().max(8 * 1024 * 1024).default(DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES),
})

export type CodexOcrSettings = z.infer<typeof codexSettingsSchema>

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/codex',
  edition: 'oss',
  label: 'OpenAI Codex CLI OCR',
  processingLocation: 'external',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: CODEX_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: codexSettingsSchema,
  create(settings) {
    const validatedModel = settings.model ? validateCliIdentifier(settings.model, 'model') : undefined
    const prompt = settings.prompt ?? DEFAULT_OCR_PROMPT
    const cliEnv = buildAllowlistedCliEnv([
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'CODEX_HOME',
      'XDG_CONFIG_HOME',
    ])

    return {
      id: 'open-mercato/codex',
      label: validatedModel ? `OpenAI Codex CLI (${validatedModel})` : 'OpenAI Codex CLI',
      processingLocation: 'external',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: CODEX_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal, deadlineMs }) {
        await runSandboxedOcrCli({
          binary: settings.binary,
          args: ['--version'],
          cwd: tmpdir(),
          env: cliEnv,
          signal,
          timeoutMs: deadlineMs,
          maxOutputBytes: 32 * 1024,
          providerLabel: 'Codex CLI',
        })
      },

      async recognizePage(input) {
        validateOcrImageInput(input, CODEX_OCR_SUPPORTED_MEDIA_TYPES)
        return withPrivateOcrTempImage(input.image, input.mediaType, async ({ tempDir, imagePath }) => {
          const outputPath = path.join(tempDir, 'result.txt')
          const args = [
            'exec',
            '-i',
            imagePath,
            '--sandbox',
            'read-only',
            '--skip-git-repo-check',
            '-o',
            outputPath,
            ...(validatedModel ? ['--model', validatedModel] : []),
            ...(settings.reasoningEffort ? ['-c', `model_reasoning_effort="${settings.reasoningEffort}"`] : []),
            '--',
            prompt,
          ]
          const result = await runSandboxedOcrCli({
            binary: settings.binary,
            args,
            cwd: tempDir,
            env: cliEnv,
            signal: input.signal,
            timeoutMs: settings.timeoutMs,
            maxOutputBytes: settings.maxOutputBytes,
            providerLabel: 'Codex CLI',
          })
          let fileOutput = ''
          try {
            const handle = await open(outputPath, 'r')
            try {
              const buf = Buffer.allocUnsafe(settings.maxOutputBytes)
              const { bytesRead } = await handle.read(buf, 0, settings.maxOutputBytes, 0)
              fileOutput = buf.subarray(0, bytesRead).toString('utf8')
            } finally {
              await handle.close()
            }
          } catch {
            fileOutput = ''
          }
          const text = fileOutput.trim().length > 0 ? fileOutput : result.stdout
          return { text: normalizeRecognizedText(text, input.maxOutputChars) }
        })
      },
    }
  },
})

export default ocrProvider
