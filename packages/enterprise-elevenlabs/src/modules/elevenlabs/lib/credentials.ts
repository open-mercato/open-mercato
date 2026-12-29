import { z } from 'zod'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID, ELEVENLABS_SECRET_ROTATION_GRACE_MS } from './constants'
import { normalizeElevenLabsRegion, resolveElevenLabsBaseUrl, resolveTestApiBaseUrlOverride, type ElevenLabsRegion } from './regions'
import { createElevenLabsClient, type ElevenLabsClient, type ElevenLabsFetch } from './client'
import { computeCredentialRouteKey } from './route-keys'

export type ElevenLabsCredentialsStore = {
  getRaw: (integrationId: string, scope: IntegrationScope) => Promise<Record<string, unknown> | null>
  save: (integrationId: string, credentials: Record<string, unknown>, scope: IntegrationScope) => Promise<void>
}

const optionalSecret = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value ? value : null))

export const storedCredentialsSchema = z
  .object({
    apiKey: optionalSecret,
    region: z.unknown().optional(),
    postCallWebhookSecret: optionalSecret,
    toolSecret: optionalSecret,
    testApiBaseUrl: z.unknown().optional(),
  })
  .loose()

export type ElevenLabsCredentials = {
  apiKey: string | null
  region: ElevenLabsRegion
  baseUrl: string
  postCallWebhookSecret: string | null
  toolSecret: string | null
}

export const runtimeStateSchema = z
  .object({
    postCallWebhookId: z.string().trim().min(1).nullable().optional(),
    postCallWebhookRouteKey: z.string().trim().min(1).nullable().optional(),
    toolSecretPrevious: z.string().trim().min(1).nullable().optional(),
    toolSecretRotatedAt: z.string().trim().min(1).nullable().optional(),
    postCallWebhookSecretPrevious: z.string().trim().min(1).nullable().optional(),
    postCallWebhookSecretRotatedAt: z.string().trim().min(1).nullable().optional(),
  })
  .loose()

export type ElevenLabsRuntimeState = z.infer<typeof runtimeStateSchema>

export function parseElevenLabsCredentials(
  raw: Record<string, unknown> | null | undefined,
  env: Record<string, string | undefined> = process.env,
): ElevenLabsCredentials {
  const parsed = storedCredentialsSchema.safeParse(raw ?? {})
  const data = parsed.success ? parsed.data : { apiKey: null, postCallWebhookSecret: null, toolSecret: null, region: undefined, testApiBaseUrl: undefined }
  const region = normalizeElevenLabsRegion(data.region)
  const override = resolveTestApiBaseUrlOverride(data.testApiBaseUrl, env)
  return {
    apiKey: data.apiKey ?? null,
    region,
    baseUrl: override ?? resolveElevenLabsBaseUrl(region),
    postCallWebhookSecret: data.postCallWebhookSecret ?? null,
    toolSecret: data.toolSecret ?? null,
  }
}

export async function readElevenLabsCredentials(
  store: Pick<ElevenLabsCredentialsStore, 'getRaw'>,
  scope: IntegrationScope,
): Promise<ElevenLabsCredentials> {
  return parseElevenLabsCredentials(await store.getRaw(ELEVENLABS_INTEGRATION_ID, scope))
}

export async function readRuntimeState(
  store: Pick<ElevenLabsCredentialsStore, 'getRaw'>,
  scope: IntegrationScope,
): Promise<ElevenLabsRuntimeState> {
  const parsed = runtimeStateSchema.safeParse((await store.getRaw(ELEVENLABS_RUNTIME_STATE_ID, scope)) ?? {})
  return parsed.success ? parsed.data : {}
}

export async function writeRuntimeState(
  store: ElevenLabsCredentialsStore,
  scope: IntegrationScope,
  patch: Partial<ElevenLabsRuntimeState>,
): Promise<ElevenLabsRuntimeState> {
  const current = await readRuntimeState(store, scope)
  const next: ElevenLabsRuntimeState = { ...current, ...patch }
  await store.save(ELEVENLABS_RUNTIME_STATE_ID, next, scope)
  return next
}

/** Saves one credentials field without dropping the others (the stored blob is replaced as a whole). */
export async function saveCredentialField(
  store: ElevenLabsCredentialsStore,
  scope: IntegrationScope,
  field: 'apiKey' | 'region' | 'postCallWebhookSecret' | 'toolSecret',
  value: string,
): Promise<void> {
  const current = (await store.getRaw(ELEVENLABS_INTEGRATION_ID, scope)) ?? {}
  await store.save(ELEVENLABS_INTEGRATION_ID, { ...current, [field]: value }, scope)
}

/** Current secret plus the previous one while its rotation grace window is open. */
export function acceptedSecrets(
  current: string | null,
  previous: string | null | undefined,
  rotatedAt: string | null | undefined,
  now: Date = new Date(),
): string[] {
  const secrets: string[] = []
  if (current) secrets.push(current)
  if (previous && rotatedAt) {
    const rotated = Date.parse(rotatedAt)
    if (!Number.isNaN(rotated) && now.getTime() - rotated <= ELEVENLABS_SECRET_ROTATION_GRACE_MS) secrets.push(previous)
  }
  return secrets
}

export function credentialRouteKeyFor(credentials: ElevenLabsCredentials): string | null {
  return credentials.apiKey ? computeCredentialRouteKey(credentials.apiKey) : null
}

const ELEVENLABS_NOT_CONFIGURED_BRAND = Symbol.for('open-mercato.elevenlabs.not-configured')

export class ElevenLabsNotConfiguredError extends Error {
  readonly [ELEVENLABS_NOT_CONFIGURED_BRAND] = true

  constructor() {
    super('[internal] ElevenLabs API key is not configured')
    this.name = 'ElevenLabsNotConfiguredError'
  }
}

export function isElevenLabsNotConfiguredError(error: unknown): error is ElevenLabsNotConfiguredError {
  if (error instanceof ElevenLabsNotConfiguredError) return true
  return typeof error === 'object' && error !== null
    && (error as Record<PropertyKey, unknown>)[ELEVENLABS_NOT_CONFIGURED_BRAND] === true
}

export type ElevenLabsClientFactory = (scope: IntegrationScope) => Promise<ElevenLabsClient>

/**
 * DI factory (`elevenLabsClientFactory`): resolves the credentials fresh on every call so a rotated
 * key is used immediately and nothing secret is cached in memory.
 */
export function createElevenLabsClientFactory(deps: {
  credentialsService: Pick<ElevenLabsCredentialsStore, 'getRaw'>
  fetchImpl?: ElevenLabsFetch
}): ElevenLabsClientFactory {
  return async (scope) => {
    const credentials = await readElevenLabsCredentials(deps.credentialsService, scope)
    if (!credentials.apiKey) throw new ElevenLabsNotConfiguredError()
    return createElevenLabsClient({ apiKey: credentials.apiKey, baseUrl: credentials.baseUrl, fetchImpl: deps.fetchImpl })
  }
}
