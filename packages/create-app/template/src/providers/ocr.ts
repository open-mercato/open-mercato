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
// @open-mercato/ocr-provider-openai (MIT) is enabled by default using OPENAI_API_KEY,
// OCR_MODEL, and OCR_DEFAULT_PROMPT. Set OM_DOCUMENT_OCR_PROVIDER=off to disable
// deployment-managed page OCR.
//
// The 8 additional first-party provider packages below (tesseract, ollama, openrouter,
// azure, google, claude, antigravity, codex) are commercial Open Mercato Enterprise
// packages (see each package's LICENSE.md and packages/enterprise/README.md). They are
// only enabled at runtime when OM_ENABLE_ENTERPRISE_MODULES=true in a licensed
// Enterprise deployment.
//
// To add another provider in a standalone app, install its npm package as a direct
// dependency, append its defineOcrProviderRegistration() entry below, run
// `yarn generate`, and set the same OM_DOCUMENT_OCR_PROVIDER (and
// OM_ENABLE_ENTERPRISE_MODULES=true for Enterprise providers) on web, workers, and CLI.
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
  // Enterprise first-party OCR providers (commercial license + OM_ENABLE_ENTERPRISE_MODULES=true required;
  // install from your Enterprise distribution first): @open-mercato/enterprise-ocr-provider-tesseract,
  // @open-mercato/enterprise-ocr-provider-ollama, @open-mercato/enterprise-ocr-provider-openrouter,
  // @open-mercato/enterprise-ocr-provider-azure, @open-mercato/enterprise-ocr-provider-google,
  // @open-mercato/enterprise-ocr-provider-claude, @open-mercato/enterprise-ocr-provider-antigravity,
  // @open-mercato/enterprise-ocr-provider-codex.
]
