import { tmpdir } from 'node:os'
import { z } from 'zod'
import {
  assertEnterpriseOcrProviderEnabled,
  buildAllowlistedCliEnv,
  DEFAULT_OCR_PAGE_TIMEOUT_MS,
  DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES,
  defineOcrProvider,
  normalizeRecognizedText,
  OCR_PROVIDER_CONTRACT_VERSION,
  OcrProviderError,
  runSandboxedOcrCli,
  validateOcrImageInput,
  withPrivateOcrTempImage,
} from '@open-mercato/shared/lib/ocr/provider'

const LANGUAGE_PACK_PATTERN = /^[a-zA-Z0-9_]+(\+[a-zA-Z0-9_]+)*$/

export const TESSERACT_OCR_SUPPORTED_MEDIA_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/tiff',
  'image/bmp',
  'image/gif',
] as const

const tesseractSettingsSchema = z.object({
  binary: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !/[\0\r\n]/.test(v), 'invalid binary path')
    .default('tesseract'),
  languages: z
    .string()
    .trim()
    .regex(LANGUAGE_PACK_PATTERN, 'invalid tesseract language pack spec')
    .default('eng'),
  tessdataPrefix: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !/[\0\r\n]/.test(v), 'invalid tessdata path')
    .optional(),
  psm: z.coerce.number().int().min(0).max(13).default(3),
  oem: z.coerce.number().int().min(0).max(3).default(3),
  timeoutMs: z.coerce.number().int().positive().max(300_000).default(DEFAULT_OCR_PAGE_TIMEOUT_MS),
  maxOutputBytes: z.coerce.number().int().positive().max(8 * 1024 * 1024).default(DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES),
})

export type TesseractOcrSettings = z.infer<typeof tesseractSettingsSchema>

export const ocrProvider = defineOcrProvider({
  contractVersion: OCR_PROVIDER_CONTRACT_VERSION,
  id: 'open-mercato/tesseract',
  edition: 'enterprise',
  label: 'Tesseract (On-Host)',
  processingLocation: 'on-host',
  acceptsPartitionModelOverride: false,
  supportedMediaTypes: TESSERACT_OCR_SUPPORTED_MEDIA_TYPES,
  settingsSchema: tesseractSettingsSchema,
  create(settings, host) {
    assertEnterpriseOcrProviderEnabled('open-mercato/tesseract', host)
    const cliEnv = buildAllowlistedCliEnv(
      ['TESSDATA_PREFIX', 'OMP_THREAD_LIMIT'],
      {
        ...(settings.tessdataPrefix ? { TESSDATA_PREFIX: settings.tessdataPrefix } : {}),
        OMP_THREAD_LIMIT: '1',
      },
    )

    return {
      id: 'open-mercato/tesseract',
      label: 'Tesseract (On-Host)',
      processingLocation: 'on-host',
      acceptsPartitionModelOverride: false,
      supportedMediaTypes: TESSERACT_OCR_SUPPORTED_MEDIA_TYPES,

      async probe({ signal, deadlineMs }) {
        const result = await runSandboxedOcrCli({
          binary: settings.binary,
          args: ['--list-langs'],
          cwd: tmpdir(),
          env: cliEnv,
          signal,
          timeoutMs: deadlineMs,
          maxOutputBytes: 64 * 1024,
          providerLabel: 'Tesseract',
        })
        const availableLangs = new Set(
          `${result.stdout}\n${result.stderr}`
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith('List of available')),
        )
        const required = settings.languages.split('+').filter(Boolean)
        for (const lang of required) {
          if (!availableLangs.has(lang)) {
            throw new OcrProviderError(
              'unavailable',
              `[ocr] Tesseract language pack "${lang}" is not installed.`,
            )
          }
        }
      },

      async recognizePage(input) {
        validateOcrImageInput(input, TESSERACT_OCR_SUPPORTED_MEDIA_TYPES)
        return withPrivateOcrTempImage(input.image, input.mediaType, async ({ tempDir, imagePath }) => {
          const result = await runSandboxedOcrCli({
            binary: settings.binary,
            args: [
              imagePath,
              'stdout',
              '-l',
              settings.languages,
              '--psm',
              String(settings.psm),
              '--oem',
              String(settings.oem),
            ],
            cwd: tempDir,
            env: cliEnv,
            signal: input.signal,
            timeoutMs: settings.timeoutMs,
            maxOutputBytes: settings.maxOutputBytes,
            providerLabel: 'Tesseract',
          })
          return { text: normalizeRecognizedText(result.stdout, input.maxOutputChars) }
        })
      },
    }
  },
})

export default ocrProvider
