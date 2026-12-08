import openaiMetadata from '@open-mercato/ocr-provider-openai/package.json'
// <template-strip:optional-ocr-imports>
import tesseractMetadata from '@open-mercato/enterprise-ocr-provider-tesseract/package.json'
import ollamaMetadata from '@open-mercato/enterprise-ocr-provider-ollama/package.json'
import openrouterMetadata from '@open-mercato/enterprise-ocr-provider-openrouter/package.json'
import azureMetadata from '@open-mercato/enterprise-ocr-provider-azure/package.json'
import googleMetadata from '@open-mercato/enterprise-ocr-provider-google/package.json'
import claudeMetadata from '@open-mercato/enterprise-ocr-provider-claude/package.json'
import antigravityMetadata from '@open-mercato/enterprise-ocr-provider-antigravity/package.json'
import codexMetadata from '@open-mercato/enterprise-ocr-provider-codex/package.json'
// </template-strip:optional-ocr-imports>
import { defineOcrProviderRegistration } from '@open-mercato/shared/lib/ocr/provider'

function optionalEnv(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

function optionalBoolEnv(name: string): boolean | undefined {
  const value = process.env[name]?.trim().toLowerCase()
  if (!value) return undefined
  if (value === 'true' || value === '1' || value === 'yes') return true
  if (value === 'false' || value === '0' || value === 'no') return false
  return undefined
}

function optionalCsvEnv(name: string): string[] | undefined {
  const value = optionalEnv(name)
  if (!value) return undefined
  const items = value.split(',').map((item) => item.trim()).filter(Boolean)
  return items.length > 0 ? items : undefined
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
  // <template-strip:optional-ocr-providers>
  defineOcrProviderRegistration({
    packageMetadata: tesseractMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-tesseract').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      binary: optionalEnv('OM_OCR_TESSERACT_BIN'),
      languages: optionalEnv('OM_OCR_TESSERACT_LANGS'),
      tessdataPrefix: optionalEnv('TESSDATA_PREFIX'),
      psm: optionalEnv('OM_OCR_TESSERACT_PSM'),
      oem: optionalEnv('OM_OCR_TESSERACT_OEM'),
      timeoutMs: optionalEnv('OM_OCR_TESSERACT_TIMEOUT_MS'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: ollamaMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-ollama').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      baseUrl: optionalEnv('OLLAMA_BASE_URL'),
      apiKey: optionalEnv('OLLAMA_API_KEY'),
      driver: optionalEnv('OLLAMA_OCR_DRIVER'),
      model: optionalEnv('OLLAMA_OCR_MODEL') ?? optionalEnv('OLLAMA_MODEL'),
      prompt: optionalEnv('OLLAMA_OCR_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      think: optionalBoolEnv('OLLAMA_OCR_THINK'),
      keepAlive: optionalEnv('OLLAMA_OCR_KEEP_ALIVE'),
      allowPrivateHosts: optionalBoolEnv('OLLAMA_OCR_ALLOW_PRIVATE_HOSTS'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: openrouterMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-openrouter').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      apiKey: optionalEnv('OPENROUTER_API_KEY'),
      baseUrl: optionalEnv('OPENROUTER_BASE_URL'),
      model: optionalEnv('OPENROUTER_OCR_MODEL'),
      prompt: optionalEnv('OPENROUTER_OCR_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      httpReferer: optionalEnv('OPENROUTER_HTTP_REFERER'),
      appTitle: optionalEnv('OPENROUTER_APP_TITLE'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: azureMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-azure').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      mode: optionalEnv('AZURE_OCR_MODE'),
      visionEndpoint: optionalEnv('AZURE_OCR_ENDPOINT'),
      visionApiKey: optionalEnv('AZURE_OCR_API_KEY'),
      documentIntelligenceEndpoint: optionalEnv('AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT'),
      documentIntelligenceApiKey: optionalEnv('AZURE_DOCUMENT_INTELLIGENCE_API_KEY'),
      openaiBaseUrl: optionalEnv('AZURE_OPENAI_BASE_URL') ?? optionalEnv('AZURE_OPENAI_ENDPOINT'),
      openaiApiKey: optionalEnv('AZURE_OPENAI_API_KEY'),
      apiVersion:
        optionalEnv('AZURE_OCR_API_VERSION')
        ?? optionalEnv('AZURE_DOCUMENT_INTELLIGENCE_API_VERSION')
        ?? optionalEnv('AZURE_OPENAI_API_VERSION'),
      language: optionalEnv('AZURE_OCR_LANGUAGE'),
      deployment: optionalEnv('AZURE_OPENAI_OCR_DEPLOYMENT') ?? optionalEnv('AZURE_OPENAI_MODEL'),
      prompt: optionalEnv('AZURE_OCR_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      pollIntervalMs: optionalEnv('AZURE_DOCUMENT_INTELLIGENCE_POLL_INTERVAL_MS'),
      maxPollAttempts: optionalEnv('AZURE_DOCUMENT_INTELLIGENCE_MAX_POLL_ATTEMPTS'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: googleMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-google').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      mode: optionalEnv('GOOGLE_OCR_MODE'),
      cloudVisionApiKey: optionalEnv('GOOGLE_CLOUD_VISION_API_KEY') ?? optionalEnv('GOOGLE_OCR_API_KEY'),
      geminiApiKey: optionalEnv('GOOGLE_GENERATIVE_AI_API_KEY') ?? optionalEnv('GEMINI_API_KEY'),
      endpoint: optionalEnv('GOOGLE_CLOUD_VISION_ENDPOINT') ?? optionalEnv('GOOGLE_GEMINI_ENDPOINT'),
      model: optionalEnv('GOOGLE_OCR_MODEL'),
      languageHints: optionalCsvEnv('GOOGLE_OCR_LANGUAGE_HINTS'),
      prompt: optionalEnv('GOOGLE_OCR_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: claudeMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-claude').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      mode: optionalEnv('CLAUDE_OCR_MODE'),
      apiKey: optionalEnv('ANTHROPIC_API_KEY'),
      baseUrl: optionalEnv('ANTHROPIC_BASE_URL'),
      model: optionalEnv('CLAUDE_OCR_MODEL'),
      prompt: optionalEnv('CLAUDE_OCR_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      maxTokens: optionalEnv('CLAUDE_OCR_MAX_TOKENS'),
      binary: optionalEnv('OM_OCR_CLAUDE_BIN'),
      timeoutMs: optionalEnv('CLAUDE_OCR_TIMEOUT_MS'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: antigravityMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-antigravity').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      binary: optionalEnv('OM_OCR_ANTIGRAVITY_BIN'),
      model: optionalEnv('OM_OCR_ANTIGRAVITY_MODEL'),
      effort: optionalEnv('OM_OCR_ANTIGRAVITY_EFFORT'),
      prompt: optionalEnv('OM_OCR_ANTIGRAVITY_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      timeoutMs: optionalEnv('OM_OCR_ANTIGRAVITY_TIMEOUT_MS'),
    }),
  }),
  defineOcrProviderRegistration({
    packageMetadata: codexMetadata,
    load: () => import('@open-mercato/enterprise-ocr-provider-codex').then(({ ocrProvider }) => ocrProvider),
    settings: () => ({
      binary: optionalEnv('OM_OCR_CODEX_BIN'),
      model: optionalEnv('OM_OCR_CODEX_MODEL'),
      reasoningEffort: optionalEnv('OM_OCR_CODEX_REASONING_EFFORT'),
      prompt: optionalEnv('OM_OCR_CODEX_PROMPT') ?? optionalEnv('OCR_DEFAULT_PROMPT'),
      timeoutMs: optionalEnv('OM_OCR_CODEX_TIMEOUT_MS'),
    }),
  }),
  // </template-strip:optional-ocr-providers>
]
