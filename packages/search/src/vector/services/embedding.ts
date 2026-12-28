import { embed, RetryError } from 'ai'
import type { EmbeddingModel } from 'ai'
import { createOpenAI } from '@ai-sdk/openai'

// Local type definition to avoid @ai-sdk/provider version conflicts
// Matches SharedV3ProviderOptions = Record<string, JSONObject>
type JSONValue = string | number | boolean | null | JSONValue[] | { [key: string]: JSONValue }
type JSONObject = { [key: string]: JSONValue }
type ProviderOptions = Record<string, JSONObject>
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createMistral } from '@ai-sdk/mistral'
import { createCohere } from '@ai-sdk/cohere'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createOllama } from 'ai-sdk-ollama'
import type { EmbeddingProviderId, EmbeddingProviderConfig } from '../types'
import { EMBEDDING_PROVIDERS, DEFAULT_EMBEDDING_CONFIG } from '../types'
import {
  assertSafeOllamaBaseUrl,
  assertTenantOllamaBaseUrl,
  safeOllamaFetch,
  UnsafeOllamaBaseUrlError,
} from '../lib/ollama-url-safety'

export type EmbeddingServiceOptions = {
  apiKey?: string
  model?: string
  config?: EmbeddingProviderConfig
  /** Enforce the operator tenant destination allowlist when constructing Ollama clients from config.baseUrl */
  enforceTenantDestinationPolicy?: boolean
}

type OllamaClient = ReturnType<typeof createOllama>

type ProviderClient = ReturnType<typeof createOpenAI>
  | ReturnType<typeof createGoogleGenerativeAI>
  | ReturnType<typeof createMistral>
  | ReturnType<typeof createCohere>
  | ReturnType<typeof createAmazonBedrock>
  | OllamaClient

const DEFAULT_EMBEDDING_TIMEOUT_MS = 3_000

function resolveEmbeddingTimeoutMs(): number {
  const rawValue = process.env.VECTOR_EMBEDDING_TIMEOUT_MS
  if (!rawValue) return DEFAULT_EMBEDDING_TIMEOUT_MS
  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_EMBEDDING_TIMEOUT_MS
  }
  return parsed
}

// createEmbedding() races the WHOLE SDK retry loop against
// VECTOR_EMBEDDING_TIMEOUT_MS, so the deadline is a total budget and every retry
// spends it. For a provider that keeps failing, the SDK default of 2 cannot fit:
// the second backoff alone pushes the loop past the 3s default, so the deadline
// won and the caller got the fabricated timeoutError() below instead of the
// provider's error. A transient failure followed by success recovers after the
// first backoff at any budget of 1 or more.
//
// For a persistent failure with no Retry-After, 1 is the largest budget that
// fits: a fast transient failure then success still resolves at ~2.2s, and a
// permanent error rejects at ~2.25s with an AI_RetryError that unwrapRetryError()
// turns back into the provider's own code. Raise it alongside
// VECTOR_EMBEDDING_TIMEOUT_MS. 0 exists because a Retry-After longer than the
// remaining budget makes every non-zero value non-diagnostic.
const DEFAULT_EMBEDDING_MAX_RETRIES = 1

const MAX_EMBEDDING_MAX_RETRIES = 30

function resolveEmbeddingMaxRetries(): number {
  const rawValue = process.env.VECTOR_EMBEDDING_MAX_RETRIES
  if (!rawValue) return DEFAULT_EMBEDDING_MAX_RETRIES
  const parsed = Number.parseInt(rawValue, 10)
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_EMBEDDING_MAX_RETRIES
  }
  return Math.min(parsed, MAX_EMBEDDING_MAX_RETRIES)
}

// With a non-zero retry budget the SDK wraps the provider error in an
// AI_RetryError whose own statusCode/data are empty; unwrap to the last real
// attempt so the classification below sees the provider's code.
function unwrapRetryError(err: unknown): unknown {
  const candidate = err as { name?: string; lastError?: unknown; errors?: unknown[] } | null
  if (!candidate) return err
  if (!RetryError.isInstance(err) && candidate.name !== 'AI_RetryError') return err
  if (candidate.lastError) return candidate.lastError
  if (Array.isArray(candidate.errors) && candidate.errors.length > 0) {
    return candidate.errors[candidate.errors.length - 1]
  }
  return err
}

// Report what was observed. Nothing here knows WHY the deadline elapsed, and
// naming envKeyRequired asserts a cause with no evidence behind it. The
// `[vector.embedding] ` prefix makes the default branch of the classification
// below pass this message through verbatim instead of appending its own
// "Check <KEY>".
function timeoutError(providerId: EmbeddingProviderId, timeoutMs: number): Error {
  const providerInfo = EMBEDDING_PROVIDERS[providerId]
  return new Error(
    `[vector.embedding] ${providerInfo.name} embedding request exceeded the ${timeoutMs}ms ` +
      `VECTOR_EMBEDDING_TIMEOUT_MS deadline before the provider answered; raise it to surface ` +
      `the provider's own error.`,
  )
}

export type EmbeddingPurpose = 'document' | 'query'

// Cohere v3+ embeddings are asymmetric: queries must use `search_query`, indexed content `search_document`.
const cohereInputType = (purpose: EmbeddingPurpose) => (purpose === 'query' ? 'search_query' : 'search_document')

// Gemini embeddings accept a taskType hint; queries and indexed content should use the asymmetric pair.
const googleTaskType = (purpose: EmbeddingPurpose) => (purpose === 'query' ? 'RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT')

export class EmbeddingService {
  private config: EmbeddingProviderConfig
  private enforceTenantDestinationPolicy: boolean
  private clientCache: Map<EmbeddingProviderId, ProviderClient> = new Map()

  constructor(private readonly opts: EmbeddingServiceOptions = {}) {
    this.enforceTenantDestinationPolicy = Boolean(opts.enforceTenantDestinationPolicy)
    if (opts.config) {
      this.config = opts.config
    } else {
      this.config = {
        providerId: 'openai',
        model: opts.model ?? DEFAULT_EMBEDDING_CONFIG.model,
        dimension: DEFAULT_EMBEDDING_CONFIG.dimension,
        updatedAt: new Date().toISOString(),
      }
    }
  }

  updateConfig(
    config: EmbeddingProviderConfig,
    options?: { enforceTenantDestinationPolicy?: boolean },
  ): void {
    const nextEnforcePolicy = options?.enforceTenantDestinationPolicy ?? this.enforceTenantDestinationPolicy
    if (
      config.providerId === this.config.providerId &&
      config.model === this.config.model &&
      config.dimension === this.config.dimension &&
      config.outputDimensionality === this.config.outputDimensionality &&
      config.baseUrl === this.config.baseUrl &&
      nextEnforcePolicy === this.enforceTenantDestinationPolicy
    ) {
      return
    }
    this.config = config
    this.enforceTenantDestinationPolicy = nextEnforcePolicy
    this.clientCache.clear()
  }

  get currentConfig(): EmbeddingProviderConfig {
    return { ...this.config }
  }

  get dimension(): number {
    return this.config.outputDimensionality ?? this.config.dimension
  }

  get available(): boolean {
    return this.isProviderConfigured(this.config.providerId)
  }

  private isProviderConfigured(providerId: EmbeddingProviderId): boolean {
    switch (providerId) {
      case 'openai':
        return Boolean(this.opts.apiKey ?? process.env.OPENAI_API_KEY)
      case 'google':
        return Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY)
      case 'mistral':
        return Boolean(process.env.MISTRAL_API_KEY)
      case 'cohere':
        return Boolean(process.env.COHERE_API_KEY)
      case 'bedrock':
        return Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)
      case 'ollama':
        return true
      default:
        return false
    }
  }

  private getClient(providerId: EmbeddingProviderId): ProviderClient {
    const cached = this.clientCache.get(providerId)
    if (cached) {
      return cached
    }

    let client: ProviderClient
    switch (providerId) {
      case 'openai': {
        const apiKey = this.opts.apiKey ?? process.env.OPENAI_API_KEY
        if (!apiKey) {
          throw new Error('[vector.embedding] Missing OPENAI_API_KEY environment variable')
        }
        client = createOpenAI({ apiKey })
        break
      }
      case 'google': {
        const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY
        if (!apiKey) {
          throw new Error('[vector.embedding] Missing GOOGLE_GENERATIVE_AI_API_KEY environment variable')
        }
        client = createGoogleGenerativeAI({ apiKey })
        break
      }
      case 'mistral': {
        const apiKey = process.env.MISTRAL_API_KEY
        if (!apiKey) {
          throw new Error('[vector.embedding] Missing MISTRAL_API_KEY environment variable')
        }
        client = createMistral({ apiKey })
        break
      }
      case 'cohere': {
        const apiKey = process.env.COHERE_API_KEY
        if (!apiKey) {
          throw new Error('[vector.embedding] Missing COHERE_API_KEY environment variable')
        }
        client = createCohere({ apiKey })
        break
      }
      case 'bedrock': {
        const accessKeyId = process.env.AWS_ACCESS_KEY_ID
        const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY
        if (!accessKeyId || !secretAccessKey) {
          throw new Error('[vector.embedding] Missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY environment variables')
        }
        client = createAmazonBedrock({
          accessKeyId,
          secretAccessKey,
          sessionToken: process.env.AWS_SESSION_TOKEN || undefined,
          region: process.env.AWS_REGION ?? 'us-east-1',
        })
        break
      }
      case 'ollama': {
        const baseURL = this.config.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434'
        const tenantBaseUrl = this.enforceTenantDestinationPolicy ? this.config.baseUrl : undefined
        try {
          if (tenantBaseUrl != null) {
            assertTenantOllamaBaseUrl(tenantBaseUrl)
          } else {
            assertSafeOllamaBaseUrl(baseURL)
          }
        } catch (err) {
          if (err instanceof UnsafeOllamaBaseUrlError) {
            throw new Error(
              `[vector.embedding] Ollama base URL rejected (${err.reason}). Set OLLAMA_BASE_URL or OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST.`,
            )
          }
          throw err
        }
        client = createOllama({ baseURL, fetch: (input, init) => safeOllamaFetch(input, init, { tenantBaseUrl }) })
        break
      }
      default:
        throw new Error(`[vector.embedding] Unknown provider: ${providerId}`)
    }

    this.clientCache.set(providerId, client)
    return client
  }

  private getEmbeddingModel() {
    const client = this.getClient(this.config.providerId)
    const { providerId, model, outputDimensionality } = this.config

    switch (providerId) {
      case 'openai':
        return (client as ReturnType<typeof createOpenAI>).embedding(model)
      case 'google':
        return (client as ReturnType<typeof createGoogleGenerativeAI>).textEmbeddingModel(model)
      case 'mistral':
        return (client as ReturnType<typeof createMistral>).textEmbeddingModel(model)
      case 'cohere':
        return (client as ReturnType<typeof createCohere>).textEmbeddingModel(model)
      case 'bedrock':
        return (client as ReturnType<typeof createAmazonBedrock>).embedding(model)
      case 'ollama':
        return (client as OllamaClient).embedding(model)
      default:
        throw new Error(`[vector.embedding] Unknown provider: ${providerId}`)
    }
  }

  private getProviderOptions(purpose: EmbeddingPurpose = 'document'): ProviderOptions | undefined {
    const { providerId, outputDimensionality, model } = this.config

    if (!outputDimensionality) {
      if (providerId === 'cohere') {
        return { cohere: { inputType: cohereInputType(purpose) } }
      }
      if (providerId === 'google') {
        return { google: { taskType: googleTaskType(purpose) } }
      }
      return undefined
    }

    switch (providerId) {
      case 'openai':
        if (model === 'text-embedding-3-large' || model === 'text-embedding-3-small') {
        return { openai: { dimensions: outputDimensionality } }
        }
        return undefined
      case 'google':
        return { google: { outputDimensionality, taskType: googleTaskType(purpose) } }
      case 'bedrock':
        return { bedrock: { dimensions: outputDimensionality } }
      case 'cohere':
        return { cohere: { inputType: cohereInputType(purpose) } }
      default:
        return undefined
    }
  }

  async createEmbedding(input: string | string[], options?: { purpose?: EmbeddingPurpose }): Promise<number[]> {
    const merged = Array.isArray(input)
      ? input.map((part) => String(part ?? '')).filter((part) => part.length > 0).join('\n\n')
      : String(input ?? '')
    if (!merged.length) {
      throw new Error('[vector.embedding] Refusing to embed empty payload')
    }

    if (!this.available) {
      const providerInfo = EMBEDDING_PROVIDERS[this.config.providerId]
      throw new Error(`[vector.embedding] Provider ${providerInfo.name} is not configured. Set ${providerInfo.envKeyRequired} environment variable.`)
    }

    const model = this.getEmbeddingModel() as EmbeddingModel
    const providerOptions = this.getProviderOptions(options?.purpose)
    const timeoutMs = resolveEmbeddingTimeoutMs()

    const abortController = new AbortController()
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    try {
      const result = await Promise.race([
        embed({
          model,
          value: merged,
          abortSignal: abortController.signal,
          maxRetries: resolveEmbeddingMaxRetries(),
          ...(providerOptions && { providerOptions }),
        }),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(
            () => {
              // Abort the in-flight request so a dead/unreachable provider releases
              // its socket — and, in a worker, the per-job DB connection held while
              // this awaits — promptly, instead of lingering until the platform's
              // default network timeout and pinning pool capacity under a storm.
              abortController.abort()
              reject(timeoutError(this.config.providerId, timeoutMs))
            },
            timeoutMs,
          )
        }),
      ])
      const emb = Array.isArray(result.embedding)
        ? result.embedding
        : Array.from(result.embedding as ArrayLike<number>)
      return emb.map((n) => Number.isFinite(n) ? Number(n) : 0)
    } catch (err: unknown) {
      const error = unwrapRetryError(err) as { statusCode?: number; status?: number; response?: { status?: number; statusCode?: number; data?: { error?: { message?: string; code?: string }; message?: string } }; data?: { error?: { message?: string; code?: string } }; body?: { error?: { message?: string; code?: string } }; message?: string }
      const statusCandidate =
        error?.statusCode ?? error?.status ?? error?.response?.status ?? error?.response?.statusCode
      const status =
        typeof statusCandidate === 'number'
          ? Number.isFinite(statusCandidate) ? statusCandidate : undefined
          : typeof statusCandidate === 'string'
            ? Number.parseInt(statusCandidate, 10)
            : undefined
      const apiError = error?.data?.error ?? error?.body?.error ?? error?.response?.data?.error
      const apiMessage = apiError?.message ?? error?.response?.data?.message
      const apiCode = typeof apiError?.code === 'string' ? apiError.code : undefined
      const rawMessage = typeof apiMessage === 'string'
        ? apiMessage
        : (typeof error?.message === 'string' ? error.message : 'Embedding request failed')

      const providerInfo = EMBEDDING_PROVIDERS[this.config.providerId]
      let guidance: string
      switch (apiCode) {
        case 'insufficient_quota':
          guidance = `${providerInfo.name} usage quota exceeded. Please review your plan and billing.`
          break
        case 'invalid_api_key':
          guidance = `Invalid ${providerInfo.name} API key. Update the key and retry.`
          break
        case 'account_deactivated':
          guidance = `${providerInfo.name} account is disabled. Contact support or provide a different key.`
          break
        default:
          guidance = rawMessage.startsWith('[vector.embedding] ')
            ? rawMessage.slice('[vector.embedding] '.length)
            : rawMessage.includes('https://')
            ? rawMessage
            : rawMessage.includes(providerInfo.envKeyRequired)
              ? rawMessage
              : `${rawMessage}. Check ${providerInfo.envKeyRequired}.`
      }
      const wrapped = new Error(`[vector.embedding] ${guidance}`) as Error & { status?: number; code?: string; cause?: unknown }
      if (typeof status === 'number' && Number.isFinite(status)) {
        const normalizedStatus = status === 401 || status === 403 ? 502 : status
        if (normalizedStatus >= 400 && normalizedStatus < 600) {
          wrapped.status = normalizedStatus
        }
      }
      if (apiCode) {
        wrapped.code = apiCode
      }
      wrapped.cause = err
      throw wrapped
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle)
      }
    }
  }
}
