import openaiMetadata from '@open-mercato/ocr-provider-openai/package.json'
import { defineOcrProviderRegistration } from '@open-mercato/shared/lib/ocr/provider'

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

// Document OCR providers that recognize attachment images and scanned PDF pages.
// Registration is static and side-effect free: nothing below is loaded unless selected.
//
// Existing deployments keep working unchanged: with OM_DOCUMENT_OCR_PROVIDER unset,
// @open-mercato/ocr-provider-openai is enabled by default using OPENAI_API_KEY,
// OCR_MODEL, and OCR_DEFAULT_PROMPT. Set OM_DOCUMENT_OCR_PROVIDER=off to disable
// deployment-managed page OCR, or set it to a registered provider id such as
// open-mercato/ollama or open-mercato/tesseract.
//
// To add another provider in a standalone app, install its npm package as a direct
// dependency, append its defineOcrProviderRegistration() entry below, run
// `yarn generate`, and set the same OM_DOCUMENT_OCR_PROVIDER on web, workers, and CLI.
export const ocrProviders = [
  defineOcrProviderRegistration({
    packageMetadata: openaiMetadata,
    load: () => import('@open-mercato/ocr-provider-openai').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      apiKey: optionalEnv('OPENAI_API_KEY'),
      model: optionalEnv('OCR_MODEL'),
      prompt: optionalEnv('OCR_DEFAULT_PROMPT'),
      baseUrl: optionalEnv('OPENAI_BASE_URL'),
    }),
  }),
  // Optional first-party providers (install package first): @open-mercato/ocr-provider-tesseract,
  // @open-mercato/ocr-provider-ollama, @open-mercato/ocr-provider-openrouter, @open-mercato/ocr-provider-azure,
  // @open-mercato/ocr-provider-google, @open-mercato/ocr-provider-claude, @open-mercato/ocr-provider-antigravity,
  // @open-mercato/ocr-provider-codex.
]
