import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { buildIsolatedOcrCommand, type OcrCliIsolation } from './cli-isolation'
import { parseBooleanWithDefault } from '../boolean'
import { createLogger } from '../logger'
import { getTelemetryRuntime } from '../telemetry/runtime'
import { safeOutboundFetch, UnsafeOutboundUrlError } from '../url-safety'

export { isolatedOcrImagePath } from './cli-isolation'

/**
 * Pluggable Document OCR provider contract & runtime host
 * (specs `.ai/specs/2026-12-07-document-ocr-providers.md` & `.ai/specs/2026-12-08-additional-document-ocr-providers.md`).
 *
 * Server-only. Never import this module from browser/client bundles.
 */

export const OCR_PROVIDER_CONTRACT_VERSION = 1 as const
export const OCR_PROVIDER_ENV = 'OM_DOCUMENT_OCR_PROVIDER'
export const ENTERPRISE_OCR_MODULES_ENV = 'OM_ENABLE_ENTERPRISE_MODULES'
export const OCR_PROVIDER_OFF_VALUE = 'off'
export const DEFAULT_OCR_PROVIDER_ID = 'open-mercato/openai'
export const DEFAULT_OCR_MAX_OUTPUT_CHARS = 200_000
export const DEFAULT_OCR_PAGE_TIMEOUT_MS = 60_000
export const DEFAULT_OCR_PROBE_TIMEOUT_MS = 5_000
export const DEFAULT_OCR_STARTUP_TIMEOUT_MS = 10_000
export const DEFAULT_OCR_MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const MAX_OCR_RESPONSE_BYTES = 8 * 1024 * 1024
export const DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES = 1024 * 1024
export const DEFAULT_OCR_PROMPT =
  'Extract all text content from this image. Preserve the structure and formatting where possible. Output the text in markdown format. If there are tables, preserve them as markdown tables. If there is no text visible, respond with an empty string.'

const RESERVED_NAMESPACE = 'open-mercato'
const FIRST_PARTY_PACKAGE_SCOPE = '@open-mercato/'
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/
const CLI_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/

const logger = createLogger('shared').child({ component: 'ocr-provider' })

export type OcrProviderEdition = 'oss' | 'enterprise'
export type OcrProcessingLocation = 'on-host' | 'external'

export type OcrProviderErrorCode =
  | 'invalid_selection'
  | 'provider_disabled'
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'not_registered'
  | 'incompatible_contract'
  | 'edition_unavailable'
  | 'load_failed'
  | 'descriptor_mismatch'
  | 'invalid_settings'
  | 'unsupported_input'
  | 'timeout'
  | 'aborted'
  | 'unavailable'
  | 'transient'
  | 'closed'

export type OcrProviderSettingsIssue = { path: string; code: string }

/**
 * Host-authored sanitized OCR provider error.
 * Messages never echo API keys, bearer tokens, raw headers, or untrusted upstream error bodies.
 */
export class OcrProviderError extends Error {
  readonly code: OcrProviderErrorCode
  readonly issues: ReadonlyArray<OcrProviderSettingsIssue>
  readonly status?: number

  constructor(
    code: OcrProviderErrorCode,
    message: string,
    options: { cause?: unknown; issues?: ReadonlyArray<OcrProviderSettingsIssue>; status?: number } = {},
  ) {
    super(message)
    this.name = 'OcrProviderError'
    this.code = code
    this.issues = options.issues ?? []
    if (typeof options.status === 'number' && Number.isFinite(options.status)) {
      this.status = options.status
    }
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false, configurable: true })
    }
  }
}

export function isOcrProviderError(error: unknown): error is OcrProviderError {
  return error instanceof OcrProviderError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'OcrProviderError')
}

type SettingsParseIssue = { path: ReadonlyArray<PropertyKey>; code: string }
type SettingsParseResult<TSettings> =
  | { success: true; data: TSettings }
  | { success: false; error: { issues: ReadonlyArray<SettingsParseIssue> } }

export type OcrProviderSettingsSchema<TSettings> = {
  safeParse(input: unknown): SettingsParseResult<TSettings>
}

export type OcrProviderLogger = {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}

export type OcrProviderHost = {
  signal: AbortSignal
  deadlineMs: number
  logger: OcrProviderLogger
  /** Resolved Enterprise activation flag for the active environment; defaults to reading OM_ENABLE_ENTERPRISE_MODULES. */
  enterpriseEnabled?: boolean
}

/**
 * Page-only recognition input. Deliberately omits storage paths, filenames,
 * attachment IDs, tenant/org IDs, access principals, queues, and DB handles.
 */
export type OcrRecognizePageInput = {
  image: Buffer
  mediaType: string
  signal: AbortSignal
  maxOutputChars: number
  modelOverride?: string
}

export type OcrRecognizePageResult = {
  text: string
}

export type OcrProviderProbeOptions = {
  signal: AbortSignal
  deadlineMs: number
}

export type OcrProviderInstance = {
  readonly id: string
  readonly label: string
  readonly processingLocation: OcrProcessingLocation
  readonly acceptsPartitionModelOverride: boolean
  readonly supportedMediaTypes: ReadonlyArray<string>
  recognizePage(input: OcrRecognizePageInput): Promise<OcrRecognizePageResult>
  probe?(options: OcrProviderProbeOptions): Promise<void>
  close?(): Promise<void> | void
}

export type OcrProviderDefinition<TSettings = unknown> = {
  contractVersion: typeof OCR_PROVIDER_CONTRACT_VERSION
  id: string
  edition: OcrProviderEdition
  label: string
  processingLocation: OcrProcessingLocation
  /** Optional dynamic location resolver (e.g., Ollama loopback on-host vs remote external). */
  resolveProcessingLocation?(settings: TSettings): OcrProcessingLocation
  acceptsPartitionModelOverride: boolean
  supportedMediaTypes: ReadonlyArray<string>
  settingsSchema: OcrProviderSettingsSchema<TSettings>
  create(settings: TSettings, host: OcrProviderHost): Promise<OcrProviderInstance> | OcrProviderInstance
}

export type OcrProviderPackageMetadata = {
  name: string
  version?: string
  openMercato?: {
    ocrProvider?: {
      contractVersion?: unknown
      id?: unknown
      edition?: unknown
      label?: unknown
      processingLocation?: unknown
      acceptsPartitionModelOverride?: unknown
    }
  }
}

export type OcrProviderRegistrationInput = {
  packageMetadata: unknown
  load: () => Promise<OcrProviderDefinition>
  settings: () => unknown
}

export type OcrProviderRegistration = {
  readonly id: string
  readonly edition: OcrProviderEdition
  readonly contractVersion: typeof OCR_PROVIDER_CONTRACT_VERSION
  readonly packageName: string
  readonly packageVersion: string | null
  readonly label: string
  readonly processingLocation: OcrProcessingLocation
  readonly acceptsPartitionModelOverride: boolean
  readonly load: () => Promise<OcrProviderDefinition>
  readonly settings: () => unknown
}

export type OcrProviderEnv = Record<string, string | undefined>

export type OcrProviderSelection =
  | { kind: 'default' }
  | { kind: 'off' }
  | { kind: 'explicit'; id: string }

export type OcrProviderManifest = { ocrProviders?: unknown }
export type OcrProviderManifestLoader = () => Promise<OcrProviderManifest>

export type OcrDeploymentReasonCode =
  | 'disabled_by_operator'
  | 'missing_openai_key'
  | 'edition_unavailable'
  | 'not_registered'
  | 'invalid_selection'
  | 'invalid_settings'
  | 'unavailable'
  | 'load_failed'

/** Sanitized deployment snapshot safe for passing from server page to partition UI. */
export type OcrDeploymentSnapshot = {
  mode: 'default' | 'explicit' | 'off'
  status: 'ready' | 'disabled' | 'unavailable'
  providerId: string | null
  label: string | null
  packageName: string | null
  packageVersion: string | null
  processingLocation: OcrProcessingLocation | null
  acceptsPartitionModelOverride: boolean
  reasonCode: OcrDeploymentReasonCode | null
}

export type OcrProviderProvenance = {
  providerId: string
  packageVersion: string | null
}

export type ResolvedOcrProvider =
  | {
      kind: 'off'
      snapshot: OcrDeploymentSnapshot
    }
  | {
      kind: 'provider'
      mode: 'default' | 'explicit'
      instance: OcrProviderInstance
      provenance: OcrProviderProvenance
      snapshot: OcrDeploymentSnapshot
    }
  | {
      kind: 'unavailable'
      mode: 'default' | 'explicit'
      error: OcrProviderError
      snapshot: OcrDeploymentSnapshot
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isEdition(value: unknown): value is OcrProviderEdition {
  return value === 'oss' || value === 'enterprise'
}

function isProcessingLocation(value: unknown): value is OcrProcessingLocation {
  return value === 'on-host' || value === 'external'
}

export function isValidOcrProviderId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_ID_PATTERN.test(value)
}

function providerNamespace(id: string): string {
  return id.slice(0, id.indexOf('/'))
}

function assertDescriptorIdentity(
  value: { contractVersion?: unknown; id?: unknown; edition?: unknown },
  code: OcrProviderErrorCode,
  subject: string,
): { contractVersion: typeof OCR_PROVIDER_CONTRACT_VERSION; id: string; edition: OcrProviderEdition } {
  if (value.contractVersion !== OCR_PROVIDER_CONTRACT_VERSION) {
    throw new OcrProviderError(
      'incompatible_contract',
      `[internal] ${subject} declares an unsupported OCR provider contract version.`,
    )
  }
  if (!isValidOcrProviderId(value.id)) {
    throw new OcrProviderError(code, `[internal] ${subject} declares an invalid OCR provider id.`)
  }
  if (!isEdition(value.edition)) {
    throw new OcrProviderError(code, `[internal] ${subject} declares an invalid OCR provider edition.`)
  }
  return { contractVersion: OCR_PROVIDER_CONTRACT_VERSION, id: value.id, edition: value.edition }
}

/** Declare an OCR provider package descriptor. Pure: validates static shape only. */
export function defineOcrProvider<TSettings>(
  definition: OcrProviderDefinition<TSettings>,
): OcrProviderDefinition<TSettings> {
  assertDescriptorIdentity(definition, 'invalid_registration', 'The OCR provider descriptor')
  if (typeof definition.label !== 'string' || definition.label.trim().length === 0) {
    throw new OcrProviderError('invalid_registration', '[internal] The OCR provider descriptor needs a non-empty label.')
  }
  if (!isProcessingLocation(definition.processingLocation)) {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] The OCR provider descriptor needs a valid processingLocation (on-host or external).',
    )
  }
  if (typeof definition.acceptsPartitionModelOverride !== 'boolean') {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] The OCR provider descriptor needs a boolean acceptsPartitionModelOverride flag.',
    )
  }
  if (!Array.isArray(definition.supportedMediaTypes) || definition.supportedMediaTypes.length === 0) {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] The OCR provider descriptor needs at least one supportedMediaTypes entry.',
    )
  }
  if (!definition.settingsSchema || typeof definition.settingsSchema.safeParse !== 'function') {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] The OCR provider descriptor needs a settings schema with safeParse().',
    )
  }
  if (typeof definition.create !== 'function') {
    throw new OcrProviderError('invalid_registration', '[internal] The OCR provider descriptor needs a create() factory.')
  }
  return Object.freeze({
    ...definition,
    supportedMediaTypes: Object.freeze([...definition.supportedMediaTypes]),
  })
}

/**
 * Declare an app-owned OCR provider registration from static `package.json` metadata.
 * Side-effect free: neither `load` nor `settings` is invoked here.
 */
export function defineOcrProviderRegistration(input: OcrProviderRegistrationInput): OcrProviderRegistration {
  if (!isRecord(input)) {
    throw new OcrProviderError('invalid_registration', '[internal] An OCR provider registration must be an object.')
  }
  const metadata = input.packageMetadata
  if (!isRecord(metadata) || typeof metadata.name !== 'string' || metadata.name.trim().length === 0) {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] An OCR provider registration needs the package.json metadata of its package.',
    )
  }
  const packageName = metadata.name
  const packageVersion = typeof metadata.version === 'string' && metadata.version.trim().length > 0
    ? metadata.version.trim()
    : null
  const openMercato = isRecord(metadata.openMercato) ? metadata.openMercato : null
  const descriptor = openMercato && isRecord(openMercato.ocrProvider) ? openMercato.ocrProvider : null
  if (!descriptor) {
    throw new OcrProviderError(
      'invalid_registration',
      `[internal] Package ${packageName} does not declare openMercato.ocrProvider metadata.`,
    )
  }
  const identity = assertDescriptorIdentity(descriptor, 'invalid_registration', `Package ${packageName}`)
  if (providerNamespace(identity.id) === RESERVED_NAMESPACE && !packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
    throw new OcrProviderError(
      'reserved_id',
      `[internal] The ${RESERVED_NAMESPACE}/ OCR provider namespace is reserved for first-party packages.`,
    )
  }
  const label = typeof descriptor.label === 'string' && descriptor.label.trim().length > 0
    ? descriptor.label.trim()
    : identity.id
  const processingLocation: OcrProcessingLocation = isProcessingLocation(descriptor.processingLocation)
    ? descriptor.processingLocation
    : 'external'
  const acceptsPartitionModelOverride = descriptor.acceptsPartitionModelOverride === true
  if (typeof input.load !== 'function') {
    throw new OcrProviderError('invalid_registration', `[internal] The ${identity.id} registration needs a load() function.`)
  }
  if (typeof input.settings !== 'function') {
    throw new OcrProviderError('invalid_registration', `[internal] The ${identity.id} registration needs a settings() function.`)
  }
  return Object.freeze({
    id: identity.id,
    edition: identity.edition,
    contractVersion: identity.contractVersion,
    packageName,
    packageVersion,
    label,
    processingLocation,
    acceptsPartitionModelOverride,
    load: input.load,
    settings: input.settings,
  })
}

function isRegistration(value: unknown): value is OcrProviderRegistration {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.packageName === 'string'
    && typeof value.load === 'function'
    && typeof value.settings === 'function'
}

export function validateOcrProviderRegistrations(registrations: ReadonlyArray<unknown>): OcrProviderRegistration[] {
  const seen = new Set<string>()
  const valid: OcrProviderRegistration[] = []
  for (const entry of registrations) {
    if (!isRegistration(entry)) {
      throw new OcrProviderError(
        'invalid_registration',
        '[internal] Every ocrProviders entry must be created with defineOcrProviderRegistration().',
      )
    }
    const identity = assertDescriptorIdentity(entry, 'invalid_registration', `The ${String(entry.id)} registration`)
    if (providerNamespace(identity.id) === RESERVED_NAMESPACE && !entry.packageName.startsWith(FIRST_PARTY_PACKAGE_SCOPE)) {
      throw new OcrProviderError(
        'reserved_id',
        `[internal] The ${RESERVED_NAMESPACE}/ OCR provider namespace is reserved for first-party packages.`,
      )
    }
    if (seen.has(identity.id)) {
      throw new OcrProviderError('duplicate_id', `[internal] The OCR provider id ${identity.id} is registered more than once.`)
    }
    seen.add(identity.id)
    valid.push(entry)
  }
  return valid
}

export function readSelectedOcrProvider(env: OcrProviderEnv = process.env): OcrProviderSelection {
  const raw = env[OCR_PROVIDER_ENV]
  if (raw === undefined) return { kind: 'default' }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new OcrProviderError(
      'invalid_selection',
      `[internal] ${OCR_PROVIDER_ENV} is set but empty. Remove it, set "off", or name a registered provider id such as ${DEFAULT_OCR_PROVIDER_ID}.`,
    )
  }
  if (trimmed.toLowerCase() === OCR_PROVIDER_OFF_VALUE) {
    return { kind: 'off' }
  }
  if (!isValidOcrProviderId(trimmed)) {
    throw new OcrProviderError(
      'invalid_selection',
      `[internal] ${OCR_PROVIDER_ENV} must be "off" or a registered provider id such as ${DEFAULT_OCR_PROVIDER_ID}.`,
    )
  }
  return { kind: 'explicit', id: trimmed }
}

export function readOcrProviderManifest(manifest: OcrProviderManifest): unknown[] {
  if (!isRecord(manifest) || !Array.isArray(manifest.ocrProviders)) {
    throw new OcrProviderError(
      'invalid_registration',
      '[internal] The OCR provider manifest must export an ocrProviders array. Run yarn generate and check src/providers/ocr.ts.',
    )
  }
  return manifest.ocrProviders
}

/** Normalize an image MIME type: lowercase, strip parameters, map `image/jpg` -> `image/jpeg`. */
export function normalizeOcrMediaType(mediaType: string): string {
  const base = (mediaType || '').trim().toLowerCase().split(';')[0]?.trim() ?? ''
  if (base === 'image/jpg') return 'image/jpeg'
  return base
}

/** Validate page input at the provider boundary before invoking any transport. */
export function validateOcrImageInput(
  input: OcrRecognizePageInput,
  supportedMediaTypes: ReadonlyArray<string>,
): string {
  if (input.signal?.aborted) {
    throw new OcrProviderError('aborted', '[ocr] Page recognition was aborted before execution.')
  }
  if (!Buffer.isBuffer(input.image) || input.image.length === 0) {
    throw new OcrProviderError('unsupported_input', '[ocr] Page image buffer must be non-empty.')
  }
  if (!Number.isFinite(input.maxOutputChars) || input.maxOutputChars <= 0) {
    throw new OcrProviderError('invalid_settings', '[ocr] maxOutputChars must be a positive finite integer.')
  }
  const normalizedMedia = normalizeOcrMediaType(input.mediaType)
  const allowed = new Set(supportedMediaTypes.map((m) => normalizeOcrMediaType(m)))
  if (!normalizedMedia || !allowed.has(normalizedMedia)) {
    throw new OcrProviderError(
      'unsupported_input',
      `[ocr] Unsupported image media type "${normalizedMedia || 'unknown'}".`,
    )
  }
  return normalizedMedia
}

/** Trim and cap recognized text to the host's finite character budget. */
export function normalizeRecognizedText(text: unknown, maxOutputChars: number): string {
  if (typeof text !== 'string') return ''
  const trimmed = text.trim()
  const limit = Number.isFinite(maxOutputChars) && maxOutputChars > 0
    ? Math.floor(maxOutputChars)
    : DEFAULT_OCR_MAX_OUTPUT_CHARS
  return trimmed.length > limit ? trimmed.slice(0, limit).trimEnd() : trimmed
}

/** Map an allowlisted image MIME type to a fixed safe extension (never user filename). */
export function extensionForOcrMediaType(mediaType: string): string {
  const normalized = (mediaType || '').trim().toLowerCase().split(';')[0]?.trim()
  switch (normalized) {
    case 'image/png':
      return '.png'
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg'
    case 'image/webp':
      return '.webp'
    case 'image/gif':
      return '.gif'
    case 'image/bmp':
      return '.bmp'
    case 'image/tiff':
      return '.tiff'
    default:
      throw new OcrProviderError('unsupported_input', `[ocr] Unsupported image media type "${normalized || 'unknown'}".`)
  }
}

/** Validate CLI model/effort identifiers against strict allowlist (prevents flag injection). */
export function validateCliIdentifier(value: string, fieldName: string): string {
  const trimmed = value.trim()
  if (!CLI_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new OcrProviderError(
      'invalid_settings',
      `[ocr] Invalid ${fieldName}: must match alphanumeric identifier characters without leading dashes or whitespace.`,
    )
  }
  return trimmed
}

/** Determine whether a URL targets loopback (`127.0.0.1`, `localhost`, `::1`). */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
  } catch {
    return false
  }
}

export type OcrHttpFetchOptions = {
  signal: AbortSignal
  allowPrivate?: boolean
  allowHttp?: boolean
  maxResponseBytes?: number
  subject?: string
  fetchImpl?: typeof fetch
}

/**
 * Safe outbound HTTP fetch for OCR providers:
 * - Validates URL with `@open-mercato/shared/lib/url-safety` (`safeOutboundFetch`)
 * - Rejects non-HTTPS URLs unless `allowHttp` is true (e.g., loopback Ollama or test stubs)
 * - Explicitly rejects 3xx redirects so API keys and page images are never forwarded
 * - Maps network/abort/timeout/SSRF errors into sanitized `OcrProviderError`
 */
export async function ocrOutboundFetch(
  rawUrl: string,
  init: RequestInit,
  options: OcrHttpFetchOptions,
): Promise<Response> {
  const subject = options.subject ?? 'OCR provider endpoint'
  if (options.signal.aborted) {
    throw new OcrProviderError('aborted', `[ocr] ${subject} request aborted.`)
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new OcrProviderError('invalid_settings', `[ocr] ${subject} is not a valid URL.`)
  }
  if (parsed.username || parsed.password) {
    throw new OcrProviderError('invalid_settings', `[ocr] ${subject} must not contain embedded credentials.`)
  }
  const loopback = isLoopbackUrl(rawUrl)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (options.allowHttp || loopback))) {
    throw new OcrProviderError('invalid_settings', `[ocr] ${subject} must use https.`)
  }

  let response: Response
  try {
    response = await safeOutboundFetch(
      rawUrl,
      { ...init, redirect: 'manual', signal: options.signal },
      {
        subject,
        allowPrivate: options.allowPrivate ?? loopback,
        fetchImpl: options.fetchImpl,
      },
    )
  } catch (error) {
    if (isOcrProviderError(error)) throw error
    if (error instanceof UnsafeOutboundUrlError) {
      throw new OcrProviderError('invalid_settings', `[ocr] ${subject} rejected by URL safety policy.`, { cause: error })
    }
    const errName = (error as { name?: string } | null)?.name
    if (errName === 'TimeoutError') {
      throw new OcrProviderError('timeout', `[ocr] ${subject} request timed out.`, { cause: error })
    }
    if (errName === 'AbortError' || options.signal.aborted) {
      throw new OcrProviderError('aborted', `[ocr] ${subject} request was aborted.`, { cause: error })
    }
    throw new OcrProviderError('transient', `[ocr] ${subject} request failed due to network error.`, { cause: error })
  }

  if (response.status >= 300 && response.status < 400) {
    throw new OcrProviderError(
      'transient',
      `[ocr] ${subject} returned an unexpected HTTP redirect (${response.status}), which is not followed.`,
      { status: response.status },
    )
  }
  return response
}

/** Read response text with a strict byte ceiling before parsing. */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number = DEFAULT_OCR_MAX_RESPONSE_BYTES,
): Promise<string> {
  const cap = Math.min(Math.max(1024, Math.floor(maxBytes)), MAX_OCR_RESPONSE_BYTES)
  if (!response.body) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > cap) {
      throw new OcrProviderError('transient', '[ocr] Provider response exceeded maximum allowed size.')
    }
    return text
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > cap) {
        await reader.cancel().catch(() => undefined)
        throw new OcrProviderError('transient', '[ocr] Provider response exceeded maximum allowed size.')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}

/** Map non-2xx HTTP statuses into sanitized OcrProviderError without leaking response text. */
export function mapHttpStatusToOcrError(status: number, providerLabel: string): OcrProviderError {
  if (status === 401 || status === 403) {
    return new OcrProviderError(
      'invalid_settings',
      `[ocr] ${providerLabel} rejected credentials or authorization (HTTP ${status}).`,
      { status },
    )
  }
  if (status === 404) {
    return new OcrProviderError(
      'unavailable',
      `[ocr] ${providerLabel} endpoint or configured model was not found (HTTP 404).`,
      { status },
    )
  }
  if (status === 408 || status === 504) {
    return new OcrProviderError('timeout', `[ocr] ${providerLabel} timed out (HTTP ${status}).`, { status })
  }
  if (status === 413 || status === 415) {
    return new OcrProviderError(
      'unsupported_input',
      `[ocr] ${providerLabel} rejected the page image payload (HTTP ${status}).`,
      { status },
    )
  }
  if (status === 400 || status === 422) {
    return new OcrProviderError(
      'invalid_settings',
      `[ocr] ${providerLabel} rejected the request parameters (HTTP ${status}).`,
      { status },
    )
  }
  if (status === 429) {
    return new OcrProviderError(
      'transient',
      `[ocr] ${providerLabel} rate limit exceeded (HTTP 429).`,
      { status },
    )
  }
  return new OcrProviderError(
    'transient',
    `[ocr] ${providerLabel} failed with HTTP ${status}.`,
    { status },
  )
}

const BASE_CLI_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM'] as const

/** Build a minimal allowlisted environment for subprocess OCR providers (never inherits server secrets). */
export function buildAllowlistedCliEnv(
  extraAllowedKeys: ReadonlyArray<string> = [],
  overrides: Record<string, string | undefined> = {},
  sourceEnv: OcrProviderEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = { NO_COLOR: '1' }
  for (const key of BASE_CLI_ENV_KEYS) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) out[key] = val
  }
  for (const key of extraAllowedKeys) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) out[key] = val
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (typeof val === 'string' && val.length > 0) out[key] = val
  }
  return out
}

export type RunSandboxedCliOptions = {
  binary: string
  args: ReadonlyArray<string>
  cwd: string
  env: Record<string, string>
  signal: AbortSignal
  timeoutMs?: number
  maxOutputBytes?: number
  providerLabel: string
  isolation?: OcrCliIsolation
}

export type RunSandboxedCliResult = {
  stdout: string
  stderr: string
  exitCode: number
}

/**
 * Execute a shell-free bounded subprocess with `AbortSignal` and `SIGTERM` -> `SIGKILL` escalation.
 */
export async function runSandboxedOcrCli(options: RunSandboxedCliOptions): Promise<RunSandboxedCliResult> {
  if (/[\0\r\n]/.test(options.binary) || options.binary.trim().length === 0) {
    throw new OcrProviderError('invalid_settings', `[ocr] ${options.providerLabel} binary path is invalid.`)
  }
  if (options.signal.aborted) {
    throw new OcrProviderError('aborted', `[ocr] ${options.providerLabel} execution aborted before start.`)
  }

  const command = options.isolation
    ? await buildIsolatedOcrCommand(options.binary, options.args, options.env, options.isolation)
    : options
  if (!command) {
    throw new OcrProviderError('unavailable', `[ocr] ${options.providerLabel} requires an available Linux Bubblewrap sandbox and executable.`)
  }
  if (options.signal.aborted) {
    throw new OcrProviderError('aborted', `[ocr] ${options.providerLabel} execution aborted before start.`)
  }

  const maxOutputBytes = Math.max(1024, Math.floor(options.maxOutputBytes ?? DEFAULT_OCR_SUBPROCESS_OUTPUT_BYTES))
  const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_OCR_PAGE_TIMEOUT_MS))

  return new Promise<RunSandboxedCliResult>((resolve, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []

    const child: ChildProcess = spawn(command.binary, [...command.args], {
      shell: false,
      cwd: options.cwd,
      env: command.env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcess

    const cleanupTimers = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      options.signal.removeEventListener('abort', onAbort)
    }

    const terminateChild = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore if already exited
      }
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
        }, 2_000)
        killTimer.unref?.()
      }
    }

    const onAbort = () => {
      aborted = true
      terminateChild()
    }

    options.signal.addEventListener('abort', onAbort, { once: true })

    timeoutTimer = setTimeout(() => {
      timedOut = true
      terminateChild()
    }, timeoutMs)
    timeoutTimer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= maxOutputBytes) return
      const remaining = maxOutputBytes - stdoutBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stdoutChunks.push(slice)
      stdoutBytes += slice.length
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes >= maxOutputBytes) return
      const remaining = maxOutputBytes - stderrBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      stderrChunks.push(slice)
      stderrBytes += slice.length
    })

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      cleanupTimers()
      if (error.code === 'ENOENT' || error.code === 'EACCES') {
        reject(new OcrProviderError('unavailable', `[ocr] ${options.providerLabel} binary is not available.`, { cause: error }))
        return
      }
      reject(new OcrProviderError('transient', `[ocr] ${options.providerLabel} subprocess failed to start.`, { cause: error }))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanupTimers()
      if (timedOut) {
        reject(new OcrProviderError('timeout', `[ocr] ${options.providerLabel} execution timed out.`))
        return
      }
      if (aborted || options.signal.aborted) {
        reject(new OcrProviderError('aborted', `[ocr] ${options.providerLabel} execution was aborted.`))
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const exitCode = typeof code === 'number' ? code : 1
      if (exitCode !== 0) {
        reject(
          new OcrProviderError(
            options.isolation && stderr.startsWith('bwrap:') ? 'unavailable' : 'transient',
            `[ocr] ${options.providerLabel} exited with status ${exitCode}.`,
          ),
        )
        return
      }
      resolve({ stdout, stderr, exitCode })
    })
  })
}

/**
 * Create a private `0o700` per-invocation temporary directory containing `page.<ext>`
 * and guarantee recursive cleanup in `finally` on every outcome.
 */
export async function withPrivateOcrTempImage<T>(
  image: Buffer,
  mediaType: string,
  fn: (ctx: { tempDir: string; imagePath: string }) => Promise<T>,
): Promise<T> {
  const ext = extensionForOcrMediaType(mediaType)
  const tempDir = await mkdtemp(path.join(tmpdir(), 'om-ocr-'))
  try {
    const { chmod } = await import('node:fs/promises')
    await chmod(tempDir, 0o700).catch(() => undefined)
    const imagePath = path.join(tempDir, `page${ext}`)
    await writeFile(imagePath, image, { mode: 0o600 })
    return await fn({ tempDir, imagePath })
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

// --- Process-level registry & runtime lifecycle (shared via globalThis across Next.js / bundled chunks) ---

type CachedRuntime = {
  key: string
  manifestVersion: number
  resolved: ResolvedOcrProvider
}

type OcrProviderGlobalState = {
  registeredProviders: OcrProviderRegistration[] | null
  manifestLoader: OcrProviderManifestLoader | null
  manifestVersion: number
  cachedRuntime: CachedRuntime | null
  inflightResolve: { key: string; manifestVersion: number; promise: Promise<ResolvedOcrProvider> } | null
}

const OCR_PROVIDER_GLOBAL_KEY = Symbol.for('@open-mercato/shared/ocr-provider')

function getGlobalState(): OcrProviderGlobalState {
  const host = globalThis as Record<symbol, OcrProviderGlobalState | undefined>
  if (!host[OCR_PROVIDER_GLOBAL_KEY]) {
    host[OCR_PROVIDER_GLOBAL_KEY] = {
      registeredProviders: null,
      manifestLoader: null,
      manifestVersion: 0,
      cachedRuntime: null,
      inflightResolve: null,
    }
  }
  return host[OCR_PROVIDER_GLOBAL_KEY]!
}

export function setOcrProviderRegistrations(registrations: ReadonlyArray<unknown>): void {
  const state = getGlobalState()
  state.registeredProviders = validateOcrProviderRegistrations(registrations)
  state.manifestVersion += 1
  state.inflightResolve = null
  if (state.cachedRuntime) {
    const previous = state.cachedRuntime.resolved
    state.cachedRuntime = null
    if (previous.kind === 'provider') {
      void Promise.resolve(previous.instance.close?.()).catch(() => undefined)
    }
  }
}

export function setOcrProviderManifestLoader(loader: OcrProviderManifestLoader | null): void {
  const state = getGlobalState()
  state.manifestLoader = loader
  state.registeredProviders = null
  state.manifestVersion += 1
  state.inflightResolve = null
  if (state.cachedRuntime) {
    const previous = state.cachedRuntime.resolved
    state.cachedRuntime = null
    if (previous.kind === 'provider') {
      void Promise.resolve(previous.instance.close?.()).catch(() => undefined)
    }
  }
}

export async function closeManagedOcrProvider(): Promise<void> {
  const state = getGlobalState()
  state.inflightResolve = null
  if (!state.cachedRuntime) return
  const previous = state.cachedRuntime.resolved
  state.cachedRuntime = null
  if (previous.kind === 'provider') {
    try {
      await previous.instance.close?.()
    } catch {
      const error = new Error('[internal] Failed to close OCR provider cleanly')
      const attributes = { providerId: previous.instance.id }
      logger.warn('Failed to close OCR provider cleanly', attributes)
      getTelemetryRuntime()?.reportError(error, {
        module: 'shared',
        code: 'shared.ocr_provider_close_failed',
        attributes,
      })
    }
  }
}

/** Test-only helper: reset process-global registrations, manifest loader, and active provider cache. */
export async function resetOcrProviderRuntimeForTests(): Promise<void> {
  await closeManagedOcrProvider()
  const state = getGlobalState()
  state.registeredProviders = null
  state.manifestLoader = null
  state.manifestVersion += 1
  state.inflightResolve = null
}

async function loadRegistrations(): Promise<OcrProviderRegistration[]> {
  const state = getGlobalState()
  if (state.registeredProviders !== null) return state.registeredProviders
  if (!state.manifestLoader) return []
  let loaded: OcrProviderManifest
  try {
    loaded = await state.manifestLoader()
  } catch (error) {
    throw new OcrProviderError(
      'load_failed',
      '[internal] The OCR provider manifest could not be loaded. Check src/providers/ocr.ts.',
      { cause: error },
    )
  }
  const validated = validateOcrProviderRegistrations(readOcrProviderManifest(loaded))
  state.registeredProviders = validated
  return validated
}

export function isEnterpriseOcrProviderEnabled(env: OcrProviderEnv = process.env): boolean {
  return parseBooleanWithDefault(env[ENTERPRISE_OCR_MODULES_ENV], false)
}

export function createEnterpriseOcrUnavailableError(providerId: string): OcrProviderError {
  return new OcrProviderError(
    'edition_unavailable',
    `[ocr] OCR provider "${providerId}" is an Open Mercato Enterprise provider and requires a valid commercial license with ${ENTERPRISE_OCR_MODULES_ENV}=true across web, workers, and CLI. No fallback provider is used.`,
  )
}

/**
 * Defense-in-depth runtime gate for Enterprise-licensed OCR provider packages.
 * Call inside `create(settings, host)` in addition to the host-level check before `load()`.
 */
export function assertEnterpriseOcrProviderEnabled(
  providerId: string,
  hostOrEnv?: Pick<OcrProviderHost, 'enterpriseEnabled'> | OcrProviderEnv,
): void {
  if (hostOrEnv && 'enterpriseEnabled' in hostOrEnv && typeof hostOrEnv.enterpriseEnabled === 'boolean') {
    if (!hostOrEnv.enterpriseEnabled) {
      throw createEnterpriseOcrUnavailableError(providerId)
    }
    return
  }
  const env = (hostOrEnv && !('enterpriseEnabled' in hostOrEnv) ? hostOrEnv : process.env) as OcrProviderEnv
  if (!isEnterpriseOcrProviderEnabled(env)) {
    throw createEnterpriseOcrUnavailableError(providerId)
  }
}

function errorCodeToReason(code: OcrProviderErrorCode, isDefaultOpenAiMissingKey: boolean): OcrDeploymentReasonCode {
  if (isDefaultOpenAiMissingKey) return 'missing_openai_key'
  switch (code) {
    case 'provider_disabled':
      return 'disabled_by_operator'
    case 'edition_unavailable':
      return 'edition_unavailable'
    case 'invalid_selection':
      return 'invalid_selection'
    case 'not_registered':
      return 'not_registered'
    case 'invalid_settings':
      return 'invalid_settings'
    case 'load_failed':
    case 'incompatible_contract':
    case 'descriptor_mismatch':
    case 'invalid_registration':
    case 'duplicate_id':
    case 'reserved_id':
      return 'load_failed'
    default:
      return 'unavailable'
  }
}

async function instantiateRegistration(
  registration: OcrProviderRegistration,
  mode: 'default' | 'explicit',
  env: OcrProviderEnv,
): Promise<ResolvedOcrProvider> {
  const enterpriseEnabled = isEnterpriseOcrProviderEnabled(env)
  if (registration.edition === 'enterprise' && !enterpriseEnabled) {
    return {
      kind: 'unavailable',
      mode,
      error: createEnterpriseOcrUnavailableError(registration.id),
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: registration.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: registration.processingLocation,
        acceptsPartitionModelOverride: registration.acceptsPartitionModelOverride,
        reasonCode: 'edition_unavailable',
      },
    }
  }

  let definition: OcrProviderDefinition
  try {
    definition = await registration.load()
  } catch (error) {
    const wrapped = isOcrProviderError(error)
      ? error
      : new OcrProviderError('load_failed', `[ocr] Failed to load OCR provider ${registration.id}.`, { cause: error })
    return {
      kind: 'unavailable',
      mode,
      error: wrapped,
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: registration.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: registration.processingLocation,
        acceptsPartitionModelOverride: registration.acceptsPartitionModelOverride,
        reasonCode: errorCodeToReason(wrapped.code, false),
      },
    }
  }

  if (
    !definition
    || definition.id !== registration.id
    || definition.contractVersion !== registration.contractVersion
    || definition.edition !== registration.edition
  ) {
    const mismatch = new OcrProviderError(
      'descriptor_mismatch',
      `[ocr] OCR provider ${registration.id} descriptor does not match its package.json metadata.`,
    )
    return {
      kind: 'unavailable',
      mode,
      error: mismatch,
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: registration.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: registration.processingLocation,
        acceptsPartitionModelOverride: registration.acceptsPartitionModelOverride,
        reasonCode: 'load_failed',
      },
    }
  }

  let rawSettings: unknown
  try {
    rawSettings = registration.settings()
  } catch (error) {
    const wrapped = isOcrProviderError(error)
      ? error
      : new OcrProviderError('invalid_settings', `[ocr] Failed to read settings for ${registration.id}.`, { cause: error })
    return {
      kind: 'unavailable',
      mode,
      error: wrapped,
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: definition.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: definition.processingLocation,
        acceptsPartitionModelOverride: definition.acceptsPartitionModelOverride,
        reasonCode: errorCodeToReason(wrapped.code, false),
      },
    }
  }

  const parsed = definition.settingsSchema.safeParse(rawSettings)
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join('.'),
      code: issue.code,
    }))
    const missingDefaultOpenAiKey = mode === 'default'
      && registration.id === DEFAULT_OCR_PROVIDER_ID
      && !(env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim().length > 0)
    const err = new OcrProviderError(
      'invalid_settings',
      `[ocr] Invalid settings for OCR provider ${registration.id}.`,
      { issues },
    )
    return {
      kind: 'unavailable',
      mode,
      error: err,
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: definition.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: definition.processingLocation,
        acceptsPartitionModelOverride: definition.acceptsPartitionModelOverride,
        reasonCode: errorCodeToReason(err.code, missingDefaultOpenAiKey),
      },
    }
  }

  const resolvedLocation = definition.resolveProcessingLocation
    ? definition.resolveProcessingLocation(parsed.data)
    : definition.processingLocation

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), DEFAULT_OCR_STARTUP_TIMEOUT_MS)
  timeout.unref?.()
  try {
    const instance = await definition.create(parsed.data, {
      signal: controller.signal,
      deadlineMs: DEFAULT_OCR_STARTUP_TIMEOUT_MS,
      logger: createLogger('ocr').child({ provider: registration.id }),
      enterpriseEnabled,
    })
    const snapshot: OcrDeploymentSnapshot = {
      mode,
      status: 'ready',
      providerId: instance.id,
      label: instance.label,
      packageName: registration.packageName,
      packageVersion: registration.packageVersion,
      processingLocation: instance.processingLocation ?? resolvedLocation,
      acceptsPartitionModelOverride: instance.acceptsPartitionModelOverride,
      reasonCode: null,
    }
    return {
      kind: 'provider',
      mode,
      instance,
      provenance: {
        providerId: instance.id,
        packageVersion: registration.packageVersion,
      },
      snapshot,
    }
  } catch (error) {
    const wrapped = isOcrProviderError(error)
      ? error
      : new OcrProviderError('unavailable', `[ocr] Failed to initialize OCR provider ${registration.id}.`, { cause: error })
    return {
      kind: 'unavailable',
      mode,
      error: wrapped,
      snapshot: {
        mode,
        status: 'unavailable',
        providerId: registration.id,
        label: definition.label,
        packageName: registration.packageName,
        packageVersion: registration.packageVersion,
        processingLocation: resolvedLocation,
        acceptsPartitionModelOverride: definition.acceptsPartitionModelOverride,
        reasonCode: errorCodeToReason(wrapped.code, false),
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}

function buildCacheKey(selection: OcrProviderSelection, env: OcrProviderEnv): string {
  const selectionKey = selection.kind === 'explicit' ? `explicit:${selection.id}` : selection.kind
  // Include key env indicators so unit tests toggling env vars don't get stale default snapshots.
  const openaiPresent = Boolean(env.OPENAI_API_KEY?.trim()) ? '1' : '0'
  const enterpriseEnabled = isEnterpriseOcrProviderEnabled(env) ? '1' : '0'
  return `${selectionKey}|ent=${enterpriseEnabled}|openai=${openaiPresent}|model=${env.OCR_MODEL ?? ''}|prompt=${env.OCR_DEFAULT_PROMPT ? '1' : '0'}`
}

/**
 * Resolve the deployment-managed OCR provider for the current process.
 *
 * - `OM_DOCUMENT_OCR_PROVIDER=off`: returns `{ kind: 'off' }`, preventing all provider calls.
 * - `OM_DOCUMENT_OCR_PROVIDER=<id>`: resolves strictly that registered package (never falls back to OpenAI).
 * - Unset: resolves registered `open-mercato/openai` (if present in `src/providers/ocr.ts`),
 *   or reports legacy default status if no manifest is registered (for 100% BC in older standalone bootstraps).
 */
export async function resolveManagedOcrProvider(
  env: OcrProviderEnv = process.env,
  options: { bypassCache?: boolean } = {},
): Promise<ResolvedOcrProvider> {
  let selection: OcrProviderSelection
  try {
    selection = readSelectedOcrProvider(env)
  } catch (error) {
    const wrapped = isOcrProviderError(error)
      ? error
      : new OcrProviderError('invalid_selection', '[ocr] Invalid OM_DOCUMENT_OCR_PROVIDER selection.', { cause: error })
    return {
      kind: 'unavailable',
      mode: 'explicit',
      error: wrapped,
      snapshot: {
        mode: 'explicit',
        status: 'unavailable',
        providerId: null,
        label: null,
        packageName: null,
        packageVersion: null,
        processingLocation: null,
        acceptsPartitionModelOverride: false,
        reasonCode: 'invalid_selection',
      },
    }
  }

  if (selection.kind === 'off') {
    return {
      kind: 'off',
      snapshot: {
        mode: 'off',
        status: 'disabled',
        providerId: null,
        label: null,
        packageName: null,
        packageVersion: null,
        processingLocation: null,
        acceptsPartitionModelOverride: false,
        reasonCode: 'disabled_by_operator',
      },
    }
  }

  const state = getGlobalState()
  const cacheKey = buildCacheKey(selection, env)
  const currentVersion = state.manifestVersion
  if (
    !options.bypassCache
    && state.cachedRuntime
    && state.cachedRuntime.key === cacheKey
    && state.cachedRuntime.manifestVersion === currentVersion
  ) {
    return state.cachedRuntime.resolved
  }
  if (
    !options.bypassCache
    && state.inflightResolve
    && state.inflightResolve.key === cacheKey
    && state.inflightResolve.manifestVersion === currentVersion
  ) {
    return state.inflightResolve.promise
  }

  const runResolve = async (): Promise<ResolvedOcrProvider> => {
    let registrations: OcrProviderRegistration[]
    try {
      registrations = await loadRegistrations()
    } catch (error) {
      const wrapped = isOcrProviderError(error)
        ? error
        : new OcrProviderError('load_failed', '[ocr] Failed to load OCR provider registrations.', { cause: error })
      return {
        kind: 'unavailable',
        mode: selection.kind === 'explicit' ? 'explicit' : 'default',
        error: wrapped,
        snapshot: {
          mode: selection.kind === 'explicit' ? 'explicit' : 'default',
          status: 'unavailable',
          providerId: selection.kind === 'explicit' ? selection.id : DEFAULT_OCR_PROVIDER_ID,
          label: null,
          packageName: null,
          packageVersion: null,
          processingLocation: null,
          acceptsPartitionModelOverride: selection.kind === 'default',
          reasonCode: 'load_failed',
        },
      }
    }

    const targetId = selection.kind === 'explicit' ? selection.id : DEFAULT_OCR_PROVIDER_ID
    const mode: 'default' | 'explicit' = selection.kind === 'explicit' ? 'explicit' : 'default'
    const match = registrations.find((entry) => entry.id === targetId)

    if (!match) {
      const err = new OcrProviderError(
        'not_registered',
        `[ocr] OCR provider "${targetId}" is not registered in src/providers/ocr.ts.`,
      )
      return {
        kind: 'unavailable',
        mode,
        error: err,
        snapshot: {
          mode,
          status: 'unavailable',
          providerId: targetId,
          label: mode === 'default' ? 'OpenAI Vision' : null,
          packageName: null,
          packageVersion: null,
          processingLocation: mode === 'default' ? 'external' : null,
          acceptsPartitionModelOverride: mode === 'default',
          reasonCode: mode === 'default' && !(env.OPENAI_API_KEY && env.OPENAI_API_KEY.trim())
            ? 'missing_openai_key'
            : 'not_registered',
        },
      }
    }

    const resolved = await instantiateRegistration(match, mode, env)
    if (!options.bypassCache && resolved.kind === 'provider' && state.manifestVersion === currentVersion) {
      await closeManagedOcrProvider()
      state.cachedRuntime = { key: cacheKey, manifestVersion: currentVersion, resolved }
    }
    return resolved
  }

  if (options.bypassCache) {
    return runResolve()
  }

  const promise = runResolve().finally(() => {
    if (state.inflightResolve?.promise === promise) {
      state.inflightResolve = null
    }
  })
  state.inflightResolve = { key: cacheKey, manifestVersion: currentVersion, promise }
  return promise
}

/**
 * Return a sanitized, serializable deployment snapshot for server-rendered UI disclosures.
 * Never probes remote endpoints or exposes credentials.
 */
export async function getOcrDeploymentSnapshot(env: OcrProviderEnv = process.env): Promise<OcrDeploymentSnapshot> {
  const resolved = await resolveManagedOcrProvider(env, { bypassCache: true })
  if (resolved.kind === 'provider') {
    await Promise.resolve(resolved.instance.close?.()).catch(() => undefined)
  }
  if (
    resolved.kind === 'unavailable'
    && resolved.mode === 'default'
    && resolved.error.code === 'not_registered'
    && Boolean(env.OPENAI_API_KEY?.trim())
  ) {
    // Legacy compatibility: apps without src/providers/ocr.ts still run built-in OpenAI when OPENAI_API_KEY is set.
    return {
      mode: 'default',
      status: 'ready',
      providerId: DEFAULT_OCR_PROVIDER_ID,
      label: 'OpenAI Vision',
      packageName: null,
      packageVersion: null,
      processingLocation: 'external',
      acceptsPartitionModelOverride: true,
      reasonCode: null,
    }
  }
  return resolved.snapshot
}

/**
 * Bounded readiness probe for OCR-consuming roles without uploading any document.
 */
export async function probeManagedOcrProvider(
  env: OcrProviderEnv = process.env,
  options: { timeoutMs?: number } = {},
): Promise<{
  ok: boolean
  status: 'ready' | 'disabled' | 'unavailable'
  providerId: string | null
  reasonCode: OcrDeploymentReasonCode | null
}> {
  const resolved = await resolveManagedOcrProvider(env)
  if (resolved.kind === 'off') {
    return {
      ok: true,
      status: 'disabled',
      providerId: null,
      reasonCode: 'disabled_by_operator',
    }
  }
  if (resolved.kind === 'unavailable') {
    return {
      ok: false,
      status: 'unavailable',
      providerId: resolved.snapshot.providerId,
      reasonCode: resolved.snapshot.reasonCode,
    }
  }
  if (!resolved.instance.probe) {
    return {
      ok: true,
      status: 'ready',
      providerId: resolved.instance.id,
      reasonCode: null,
    }
  }
  const deadlineMs = Math.max(100, Math.floor(options.timeoutMs ?? DEFAULT_OCR_PROBE_TIMEOUT_MS))
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  timer.unref?.()
  try {
    await resolved.instance.probe({ signal: controller.signal, deadlineMs })
    return {
      ok: true,
      status: 'ready',
      providerId: resolved.instance.id,
      reasonCode: null,
    }
  } catch (error) {
    const code = isOcrProviderError(error) ? error.code : 'unavailable'
    return {
      ok: false,
      status: 'unavailable',
      providerId: resolved.instance.id,
      reasonCode: errorCodeToReason(code, false),
    }
  } finally {
    clearTimeout(timer)
  }
}
