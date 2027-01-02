/**
 * Curated registry of OpenAI-compatible LLM backends.
 *
 * Each preset is plain data — adding a new backend takes one entry in
 * this array, zero new adapter files, and zero changes to route handlers.
 * The {@link createOpenAICompatibleProvider} factory in `./llm-adapters/openai.ts`
 * turns each preset into a concrete `LlmProvider` at bootstrap time.
 *
 * Preset model catalogs are curated snapshots as of 2026-04-14 and should
 * be updated as upstream catalogs evolve. Users can always override the
 * selected model via the `OM_AI_MODEL` env var without editing this
 * file.
 *
 * @see ./llm-adapters/openai.ts
 * @see .ai/specs/implemented/2026-04-14-llm-provider-ports-and-adapters.md
 */

import type { OpenAICompatiblePreset } from './llm-adapters/openai'

/**
 * Standard OpenAI — default OpenAI API at api.openai.com.
 */
const OPENAI_PRESET: OpenAICompatiblePreset = {
  id: 'openai',
  name: 'OpenAI',
  baseURL: undefined,
  baseURLEnvKeys: ['OPENAI_BASE_URL'],
  envKeys: ['OPENAI_API_KEY'],
  apiMode: 'responses',
  supportsInputModeration: true,
  supportsEndUserSafetyIdentifier: true,
  defaultModel: 'gpt-5.4-mini',
  defaultModels: [
    {
      id: 'gpt-5.4-mini',
      name: 'GPT-5.4 Mini',
      contextWindow: 400000,
      tags: ['budget'],
      inputModalities: ['text', 'image', 'pdf'],
    },
    {
      id: 'gpt-5',
      name: 'GPT-5',
      contextWindow: 128000,
      tags: ['flagship'],
      inputModalities: ['text', 'image', 'pdf'],
    },
    {
      id: 'gpt-4o-mini',
      name: 'GPT-4o Mini',
      contextWindow: 128000,
      tags: ['budget'],
      inputModalities: ['text', 'image', 'pdf'],
    },
    {
      id: 'gpt-4o',
      name: 'GPT-4o',
      contextWindow: 128000,
      inputModalities: ['text', 'image', 'pdf'],
    },
  ],
}

/**
 * DeepInfra — hosts open-weight flagship models at 3-12× lower cost than
 * the native APIs. The curated catalog targets the AI Assistant use case
 * (routing + tool use + conversational chat).
 */
const DEEPINFRA_PRESET: OpenAICompatiblePreset = {
  id: 'deepinfra',
  name: 'DeepInfra',
  baseURL: 'https://api.deepinfra.com/v1/openai',
  baseURLEnvKeys: ['DEEPINFRA_BASE_URL'],
  envKeys: ['DEEPINFRA_API_KEY'],
  defaultModel: 'zai-org/GLM-5.1',
  defaultModels: [
    {
      id: 'zai-org/GLM-5.1',
      name: 'GLM-5.1 (Zhipu)',
      contextWindow: 202752,
      tags: ['flagship'],
      inputModalities: ['text'],
    },
    {
      id: 'zai-org/GLM-4.7-Flash',
      name: 'GLM-4.7 Flash',
      contextWindow: 202752,
      tags: ['budget'],
      inputModalities: ['text'],
    },
    {
      id: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
      name: 'Qwen3 235B (MoE)',
      contextWindow: 262144,
      tags: ['flagship'],
      inputModalities: ['text'],
    },
    {
      id: 'meta-llama/Llama-4-Scout-17B-16E-Instruct',
      name: 'Llama 4 Scout',
      contextWindow: 327680,
      inputModalities: ['text', 'image'],
    },
    {
      id: 'deepseek-ai/DeepSeek-V3.2-Exp',
      name: 'DeepSeek V3.2',
      contextWindow: 163840,
      tags: ['reasoning'],
      inputModalities: ['text'],
    },
    {
      id: 'Qwen/Qwen3-Coder-30B-A3B-Instruct',
      name: 'Qwen3 Coder 30B',
      contextWindow: 262144,
      tags: ['coding'],
      inputModalities: ['text'],
    },
  ],
}

/**
 * Atlas Cloud — OpenAI-compatible access to a curated model catalog.
 */
const ATLAS_CLOUD_PRESET: OpenAICompatiblePreset = {
  id: 'atlas-cloud',
  name: 'Atlas Cloud',
  baseURL: 'https://api.atlascloud.ai/v1',
  baseURLEnvKeys: ['ATLASCLOUD_BASE_URL'],
  envKeys: ['ATLASCLOUD_API_KEY'],
  defaultModel: 'qwen/qwen3.7-plus',
  defaultModels: [
    {
      id: 'qwen/qwen3.7-plus',
      name: 'Qwen3.7 Plus',
      contextWindow: 1000000,
      tags: ['flagship'],
      inputModalities: ['text'],
    },
  ],
}

/**
 * Groq — specializes in low-latency inference on LPU hardware.
 * Best suited for snappy tool-use and routing, less so for long reasoning.
 */
const GROQ_PRESET: OpenAICompatiblePreset = {
  id: 'groq',
  name: 'Groq',
  baseURL: 'https://api.groq.com/openai/v1',
  baseURLEnvKeys: ['GROQ_BASE_URL'],
  envKeys: ['GROQ_API_KEY'],
  defaultModel: 'llama-3.3-70b-versatile',
  defaultModels: [
    {
      id: 'llama-3.3-70b-versatile',
      name: 'Llama 3.3 70B Versatile',
      contextWindow: 131072,
      inputModalities: ['text'],
    },
    {
      id: 'llama-4-scout-17b',
      name: 'Llama 4 Scout 17B',
      contextWindow: 131072,
      inputModalities: ['text', 'image'],
    },
    {
      id: 'mixtral-8x22b-32768',
      name: 'Mixtral 8x22B',
      contextWindow: 32768,
      inputModalities: ['text'],
    },
  ],
}

/**
 * Together AI — broad catalog of open-weight models with per-model pricing.
 */
const TOGETHER_PRESET: OpenAICompatiblePreset = {
  id: 'together',
  name: 'Together AI',
  baseURL: 'https://api.together.xyz/v1',
  baseURLEnvKeys: ['TOGETHER_BASE_URL'],
  envKeys: ['TOGETHER_API_KEY'],
  defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  defaultModels: [
    {
      id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      name: 'Llama 3.3 70B Turbo',
      contextWindow: 131072,
      inputModalities: ['text'],
    },
    {
      id: 'Qwen/Qwen2.5-72B-Instruct-Turbo',
      name: 'Qwen 2.5 72B Turbo',
      contextWindow: 32768,
      inputModalities: ['text'],
    },
  ],
}

/**
 * Fireworks AI — fast inference with a curated catalog.
 */
const FIREWORKS_PRESET: OpenAICompatiblePreset = {
  id: 'fireworks',
  name: 'Fireworks AI',
  baseURL: 'https://api.fireworks.ai/inference/v1',
  baseURLEnvKeys: ['FIREWORKS_BASE_URL'],
  envKeys: ['FIREWORKS_API_KEY'],
  defaultModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
  defaultModels: [
    {
      id: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
      name: 'Llama 3.3 70B',
      contextWindow: 131072,
      inputModalities: ['text'],
    },
  ],
}


/**
 * LiteLLM proxy — self-hosted router for arbitrary upstream providers.
 * Base URL must be supplied via `LITELLM_BASE_URL`.
 */
const LITELLM_PRESET: OpenAICompatiblePreset = {
  id: 'litellm',
  name: 'LiteLLM',
  baseURL: 'http://localhost:4000/v1',
  baseURLEnvKeys: ['LITELLM_BASE_URL'],
  envKeys: ['LITELLM_API_KEY'],
  defaultModel: 'gpt-4o-mini',
  // LiteLLM proxies arbitrary upstreams and commonly relays `vendor/model` ids
  // (e.g. `anthropic/claude-…`), so a configured selection must not slash-split.
  usesVendorPrefixedModelIds: true,
  defaultModels: [
    {
      id: 'gpt-4o-mini',
      name: 'GPT-4o Mini (via LiteLLM)',
      contextWindow: 128000,
      inputModalities: ['text', 'image'],
    },
  ],
}

/**
 * Ollama — local model runner for development and offline use.
 * Default port 11434 can be overridden via `OLLAMA_BASE_URL`.
 */
const OLLAMA_PRESET: OpenAICompatiblePreset = {
  id: 'ollama',
  name: 'Ollama (local)',
  baseURL: 'http://localhost:11434/v1',
  baseURLEnvKeys: ['OLLAMA_BASE_URL'],
  envKeys: ['OLLAMA_API_KEY'],
  defaultModel: 'llama3.3',
  defaultModels: [
    {
      id: 'llama3.3',
      name: 'Llama 3.3 (local)',
      contextWindow: 131072,
      inputModalities: ['text'],
    },
    {
      id: 'qwen2.5-coder',
      name: 'Qwen 2.5 Coder (local)',
      contextWindow: 131072,
      tags: ['coding'],
      inputModalities: ['text'],
    },
  ],
}

/**
 * OpenRouter — unified API gateway providing access to hundreds of models
 * from Anthropic, OpenAI, Google, Meta, and others via a single OpenAI-
 * compatible endpoint.
 */
const OPENROUTER_PRESET: OpenAICompatiblePreset = {
  id: 'openrouter',
  name: 'OpenRouter',
  baseURL: 'https://openrouter.ai/api/v1',
  baseURLEnvKeys: ['OPENROUTER_BASE_URL'],
  envKeys: ['OPENROUTER_API_KEY'],
  defaultModel: 'meta-llama/llama-3.3-70b-instruct',
  // OpenRouter model ids are `vendor/model` (e.g. `anthropic/claude-sonnet-4.5`);
  // the leading `anthropic/` is part of the model id, not a native-provider pin.
  usesVendorPrefixedModelIds: true,
  defaultModels: [
    {
      id: 'meta-llama/llama-3.3-70b-instruct',
      name: 'Llama 3.3 70B Instruct',
      contextWindow: 131072,
      inputModalities: ['text'],
    },
  ],
}

/**
 * Requesty — unified OpenAI-compatible LLM gateway providing access to
 * models from many providers via a single endpoint, using `provider/model`
 * naming (e.g. `openai/gpt-4o-mini`).
 */
const REQUESTY_PRESET: OpenAICompatiblePreset = {
  id: 'requesty',
  name: 'Requesty',
  baseURL: 'https://router.requesty.ai/v1',
  baseURLEnvKeys: ['REQUESTY_BASE_URL'],
  envKeys: ['REQUESTY_API_KEY'],
  defaultModel: 'openai/gpt-4o-mini',
  // Requesty uses `provider/model` naming (e.g. `openai/gpt-4o-mini`) natively.
  usesVendorPrefixedModelIds: true,
  defaultModels: [
    {
      id: 'openai/gpt-4o-mini',
      name: 'GPT-4o mini',
      contextWindow: 128000,
      inputModalities: ['text', 'image'],
    },
  ],
}

/**
 * Cheaper Inference — OpenAI-compatible LLM gateway. One API key gives
 * access to models from several labs. Model ids are bare (e.g.
 * `gpt-5.4-mini`), so no vendor prefix handling is needed.
 */
const CHEAPER_INFERENCE_PRESET: OpenAICompatiblePreset = {
  id: 'cheaperinference',
  name: 'Cheaper Inference',
  baseURL: 'https://api.cheaperinference.com/v1',
  baseURLEnvKeys: ['CHEAPER_INFERENCE_BASE_URL'],
  envKeys: ['CHEAPER_INFERENCE_API_KEY'],
  defaultModel: 'gpt-5.4-mini',
  defaultModels: [
    {
      id: 'gpt-5.4-mini',
      name: 'GPT-5.4 Mini',
      contextWindow: 400000,
      inputModalities: ['text', 'image'],
    },
  ],
}

/**
 * AI API (aiapi.network) — OpenAI-compatible API for models from several
 * labs, paid from prepaid credit. Model ids are bare (e.g. `glm-5.3-flash`),
 * so no vendor prefix handling is needed.
 */
const AIAPI_NETWORK_PRESET: OpenAICompatiblePreset = {
  id: 'aiapi-network',
  name: 'AI API (aiapi.network)',
  baseURL: 'https://api.aiapi.network/v1',
  baseURLEnvKeys: ['AIAPI_NETWORK_BASE_URL'],
  envKeys: ['AIAPI_NETWORK_API_KEY'],
  defaultModel: 'glm-5.3-flash',
  defaultModels: [
    {
      id: 'glm-5.3-flash',
      name: 'GLM 5.3 Flash',
      contextWindow: 1048576,
      tags: ['budget'],
      inputModalities: ['text', 'image'],
    },
    {
      id: 'gpt-6.1-terra',
      name: 'GPT-6.1 Terra',
      contextWindow: 1050000,
      tags: ['flagship'],
      inputModalities: ['text', 'image'],
    },
  ],
}

/**
 * LM Studio — local model server for development and offline use.
 * Default port 1234 can be overridden via `LM_STUDIO_BASE_URL`.
 * `defaultModel` is intentionally empty — LM Studio auto-detects
 * the loaded model when the request body's `model` field is empty.
 */
const LM_STUDIO_PRESET: OpenAICompatiblePreset = {
  id: 'lm-studio',
  name: 'LM Studio (local)',
  baseURL: 'http://localhost:1234/v1',
  baseURLEnvKeys: ['LM_STUDIO_BASE_URL'],
  envKeys: ['LM_STUDIO_API_KEY'],
  defaultModel: '',
  defaultModels: [],
}

/**
 * Built-in presets registered at bootstrap time. Order matters — it
 * determines the default iteration order of
 * `llmProviderRegistry.resolveFirstConfigured()` when no explicit order
 * is supplied.
 */
export const OPENAI_COMPATIBLE_PRESETS: readonly OpenAICompatiblePreset[] = [
  OPENAI_PRESET,
  DEEPINFRA_PRESET,
  ATLAS_CLOUD_PRESET,
  GROQ_PRESET,
  TOGETHER_PRESET,
  FIREWORKS_PRESET,
  LITELLM_PRESET,
  OLLAMA_PRESET,
  OPENROUTER_PRESET,
  REQUESTY_PRESET,
  LM_STUDIO_PRESET,
  CHEAPER_INFERENCE_PRESET,
  AIAPI_NETWORK_PRESET,
]
