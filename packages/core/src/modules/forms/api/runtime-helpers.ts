/**
 * Shared helpers for forms runtime API routes.
 */

import { isIP } from 'node:net'
import { NextResponse, type NextRequest } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { readRateLimitTrustProxyDepth } from '@open-mercato/shared/lib/ratelimit/config'
import {
  getRawClientIp,
  resolveRateLimiterService,
  type RateLimiterContainer,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { SubmissionServiceError, isSubmissionServiceError } from '../services/submission-service'
import { DistributionServiceError, isDistributionServiceError } from '../services/distribution-service'
import { readEmbedSettings } from '../lib/embed-frame-policy'
import { resolveInitialActorRole, sliceFormDefinition } from '../lib/form-definition-slicing'
import { isFormCompilationError, type CompiledFormVersion } from '../services/form-version-compiler'
import type {
  Form,
  FormDistribution,
  FormSubmission,
  FormSubmissionActor,
  FormSubmissionRevision,
  FormVersion,
} from '../data/entities'
import { getCommandInterceptorHttpRejection, isCommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { isCommandWriteRecoveryError } from '@open-mercato/shared/lib/commands/operation-recovery'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('forms').child({ component: 'runtime-api' })
const INTERNAL_ERROR_FALLBACK = 'Something went wrong. Please try again.'

async function resolveInternalErrorMessage(): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate('forms.errors.internal', INTERNAL_ERROR_FALLBACK)
  } catch (translationError) {
    logger.warn('Forms internal error translation failed', { err: translationError })
    return INTERNAL_ERROR_FALLBACK
  }
}

function reportRuntimeError(
  error: unknown,
  code: 'forms.runtime_error' | 'forms.command_runtime_error',
): void {
  logger.error('Forms runtime request failed', { err: error })
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'forms', code })
  } catch (telemetryError) {
    logger.warn('Forms runtime telemetry reporting failed', { err: telemetryError })
  }
}

export async function mapSubmissionError(error: unknown): Promise<NextResponse> {
  if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
  const rejection = getCommandInterceptorHttpRejection(error)
  if (rejection) return NextResponse.json(rejection.body, { status: rejection.status })
  if (isCommandWriteRecoveryError(error) || isCommandInterceptorError(error)) {
    reportRuntimeError(error, 'forms.command_runtime_error')
    return NextResponse.json({ error: 'INTERNAL_ERROR', message: await resolveInternalErrorMessage() }, { status: 500 })
  }
  if (isSubmissionServiceError(error)) {
    return NextResponse.json(
      { error: error.code, message: error.message, details: error.details ?? null },
      { status: error.httpStatus },
    )
  }
  if (isFormCompilationError(error)) {
    return NextResponse.json(
      { error: 'INVALID_FORM_SCHEMA', code: error.code, message: error.message },
      { status: 422 },
    )
  }
  reportRuntimeError(error, 'forms.runtime_error')
  return NextResponse.json({ error: 'INTERNAL_ERROR', message: await resolveInternalErrorMessage() }, { status: 500 })
}

export function isPortalSubjectForbiddenError(error: unknown): boolean {
  return isSubmissionServiceError(error) && error.code === 'SUBJECT_FORBIDDEN'
}

export async function portalSubjectForbiddenResponse(): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    {
      error: 'SUBJECT_FORBIDDEN',
      message: translate('forms.errors.subject_forbidden', 'You can only start or submit this form for yourself.'),
    },
    { status: 403 },
  )
}

export async function mapDistributionError(error: unknown): Promise<NextResponse> {
  if (isCrudHttpError(error)) return crudHttpErrorResponse(error)
  if (isDistributionServiceError(error)) {
    return NextResponse.json(
      { error: error.code, message: error.message, details: error.details ?? null },
      { status: error.httpStatus },
    )
  }
  return mapSubmissionError(error)
}

export type ResolveTrustedFormsClientIpOptions = {
  container?: RateLimiterContainer | null
  trustProxyDepth?: number
}

const IPV6_ZONE_ID_PATTERN = /^[A-Za-z0-9_.-]+$/

function stripValidatedIpv6Zone(value: string): string | null {
  const zoneIdx = value.indexOf('%')
  if (zoneIdx < 0) return value
  const zone = value.slice(zoneIdx + 1)
  if (!zone || !IPV6_ZONE_ID_PATTERN.test(zone)) return null
  return value.slice(0, zoneIdx)
}

function normalizeValidatedIp(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']')
    if (closing <= 1) return null
    const rest = trimmed.slice(closing + 1)
    if (rest !== '' && !(/^:\d+$/.test(rest) && Number(rest.slice(1)) <= 65535)) {
      return null
    }
    const inner = stripValidatedIpv6Zone(trimmed.slice(1, closing))
    return inner && isIP(inner) === 6 ? inner : null
  }

  let candidate = trimmed
  const colonCount = candidate.split(':').length - 1
  if (colonCount === 1) {
    const colonIdx = candidate.indexOf(':')
    const host = candidate.slice(0, colonIdx)
    const port = candidate.slice(colonIdx + 1)
    if (/^\d+$/.test(port) && Number(port) <= 65535 && isIP(host) === 4) {
      return host
    }
    return null
  }

  if (candidate.includes(':')) {
    const stripped = stripValidatedIpv6Zone(candidate)
    if (!stripped) return null
    candidate = stripped
  }

  return isIP(candidate) !== 0 ? candidate : null
}

/**
 * Resolves the trusted client IP for forms signing metadata and staff
 * access-audit rows.
 *
 * Uses `getRawClientIp` (preserving full host IPv6 addresses rather than
 * `/64` rate-limit buckets) with the configured trusted proxy depth
 * (`rateLimiterService.trustProxyDepth`, falling back to
 * `RATE_LIMIT_TRUST_PROXY_DEPTH`, default `0`).
 *
 * Returns `null` when no trusted proxy is configured (`depth <= 0`), when the
 * forwarding chain is shorter than `depth`, or when the extracted entry is not
 * a valid IPv4/IPv6 literal (e.g. `'unknown'` or arbitrary header text).
 */
export function resolveTrustedFormsClientIp(
  req: Request,
  options?: ResolveTrustedFormsClientIpOptions,
): string | null {
  let trustProxyDepth = options?.trustProxyDepth
  if (trustProxyDepth === undefined) {
    try {
      const limiter = resolveRateLimiterService(
        options?.container !== undefined ? { container: options.container } : undefined,
      )
      trustProxyDepth = limiter?.trustProxyDepth
    } catch (error) {
      reportTelemetryError(error, {
        module: 'forms',
        code: 'forms.trusted_client_ip_resolve_failed',
      })
      trustProxyDepth = undefined
    }
  }
  if (trustProxyDepth === undefined) {
    trustProxyDepth = readRateLimitTrustProxyDepth()
  }
  const raw = getRawClientIp(req, trustProxyDepth)
  return normalizeValidatedIp(raw)
}

/**
 * Builds the authoritative submit metadata recorded on `form_submission`.
 *
 * Signing audit (CN-3): the IP, user-agent, and UTC submit timestamp are
 * derived SERVER-SIDE here, never from the request body. The IP is resolved
 * through `resolveTrustedFormsClientIp` using the configured trusted proxy
 * depth (`RATE_LIMIT_TRUST_PROXY_DEPTH`, default `0`), recording `null` when
 * no trusted proxy address is available so a client-sent `X-Forwarded-For` or
 * `X-Real-IP` cannot forge it. Any client-supplied `submit_metadata` (e.g.
 * locale, timezone hints) is preserved, while the server-derived `ip`,
 * `userAgent`, and `serverSubmittedAt` always win.
 *
 * Together with the version-pinned (immutable) schema and the encrypted,
 * append-only revision answers (which carry the signature payload incl. the
 * consent clause SHA-256 and the signer's affirmation), this metadata forms
 * the tamper-evident signed record. Full PDF reproduction of that bundle is W3.
 */
export function buildSubmitMetadata(
  req: NextRequest,
  clientMetadata: Record<string, unknown> | null | undefined,
  options?: ResolveTrustedFormsClientIpOptions,
): Record<string, unknown> {
  const ip = resolveTrustedFormsClientIp(req, options)
  const userAgent = req.headers.get('user-agent') || null
  const sanitizedClientMetadata = clientMetadata ? { ...clientMetadata } : {}
  delete sanitizedClientMetadata.distributionId
  delete sanitizedClientMetadata.distribution_id
  return {
    ...sanitizedClientMetadata,
    ip,
    userAgent,
    serverSubmittedAt: new Date().toISOString(),
  }
}

/**
 * Serializes the published form version a distribution serves into the same
 * shape the public renderer already understands (mirrors
 * `/api/forms/by-key/:key/active`), slicing the JSON schema, ui schema, and
 * flattened field index to the effective participant role (explicit invitation
 * role, else the form version's default actor role, else the first declared
 * role). Staff-only fields not visible or editable by that role are omitted.
 */
/**
 * Reads the optional `settings.completion.{title,message}` from a distribution
 * `settings` json bag, guarding for the untyped shape. Empty / whitespace-only
 * strings collapse to `null` so the renderer falls back to its default copy.
 */
function readCompletionCopy(
  settings: Record<string, unknown> | null | undefined,
): { title: string | null; message: string | null } {
  const completion =
    settings && typeof settings === 'object' && !Array.isArray(settings)
      ? (settings as Record<string, unknown>).completion
      : undefined
  if (!completion || typeof completion !== 'object' || Array.isArray(completion)) {
    return { title: null, message: null }
  }
  const record = completion as Record<string, unknown>
  const title = typeof record.title === 'string' && record.title.trim() ? record.title : null
  const message =
    typeof record.message === 'string' && record.message.trim() ? record.message : null
  return { title, message }
}

/**
 * Reads the PUBLIC-SAFE embed display hints from a distribution's `settings`
 * bag — `theme` and `autoResize` only, and only when embedding is enabled. The
 * framing allowlist (`allowedDomains`) is NEVER echoed to a public context
 * payload (R-RS-1); it is consumed exclusively server-side by the CSP builder.
 */
function readEmbedContext(
  distribution: FormDistribution | undefined,
): { theme: 'light' | 'dark' | 'auto' | null; autoResize: boolean } | null {
  const embed = readEmbedSettings(distribution?.settings)
  if (!embed || embed.enabled !== true) return null
  return {
    theme: embed.theme ?? null,
    autoResize: embed.autoResize !== false,
  }
}

export function serializeFormContext(args: {
  form: Form
  formVersion: FormVersion
  compiled: CompiledFormVersion
  distribution?: FormDistribution
  role?: string | null
}) {
  const { form, formVersion, compiled, distribution, role } = args
  const explicitRole = typeof role === 'string' && role.trim().length > 0 ? role.trim() : null
  const effectiveRole = resolveInitialActorRole(formVersion, explicitRole)
  const fieldIndex: Record<string, unknown> = {}
  if (effectiveRole) {
    for (const [fieldKey, descriptor] of Object.entries(compiled.fieldIndex)) {
      if (!descriptor.visibleTo.includes(effectiveRole) && !descriptor.editableBy.includes(effectiveRole)) {
        continue
      }
      fieldIndex[fieldKey] = {
        key: descriptor.key,
        type: descriptor.type,
        sectionKey: descriptor.sectionKey,
        sensitive: descriptor.sensitive,
        editableBy: descriptor.editableBy,
        visibleTo: descriptor.visibleTo,
        required: descriptor.required,
      }
    }
  }
  const slicedDefinition = sliceFormDefinition(
    formVersion.schema,
    formVersion.uiSchema,
    new Set(Object.keys(fieldIndex)),
  )
  return {
    form: {
      key: form.key,
      name: form.name,
      defaultLocale: form.defaultLocale,
      supportedLocales: form.supportedLocales,
    },
    schema: slicedDefinition.schema,
    ui_schema: slicedDefinition.uiSchema,
    fieldIndex,
    completion: readCompletionCopy(distribution?.settings),
    redirect_url: distribution?.redirectUrl ?? null,
    embed: readEmbedContext(distribution),
  }
}

export async function readJsonBody<T = unknown>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T
  } catch {
    throw new SubmissionServiceError('VALIDATION_FAILED', 'Invalid JSON body.', 400)
  }
}

export function serializeSubmission(submission: FormSubmission) {
  return {
    id: submission.id,
    organizationId: submission.organizationId,
    tenantId: submission.tenantId,
    formVersionId: submission.formVersionId,
    subjectType: submission.subjectType,
    subjectId: submission.subjectId,
    status: submission.status,
    currentRevisionId: submission.currentRevisionId ?? null,
    startedBy: submission.startedBy,
    submittedBy: submission.submittedBy ?? null,
    firstSavedAt: submission.firstSavedAt?.toISOString() ?? null,
    submittedAt: submission.submittedAt?.toISOString() ?? null,
    submitMetadata: submission.submitMetadata ?? null,
    pdfSnapshotAttachmentId: submission.pdfSnapshotAttachmentId ?? null,
    anonymizedAt: submission.anonymizedAt?.toISOString() ?? null,
    erasedAt: submission.erasedAt?.toISOString() ?? null,
    createdAt: submission.createdAt?.toISOString() ?? null,
    updatedAt: submission.updatedAt?.toISOString() ?? null,
  }
}

export function serializeRevision(revision: FormSubmissionRevision) {
  return {
    id: revision.id,
    submissionId: revision.submissionId,
    revisionNumber: revision.revisionNumber,
    encryptionKeyVersion: revision.encryptionKeyVersion,
    savedAt: revision.savedAt?.toISOString() ?? null,
    savedBy: revision.savedBy,
    savedByRole: revision.savedByRole,
    changeSource: revision.changeSource,
    changedFieldKeys: revision.changedFieldKeys ?? [],
    changeSummary: revision.changeSummary ?? null,
    anonymizedAt: revision.anonymizedAt?.toISOString() ?? null,
  }
}

export function serializeActor(actor: FormSubmissionActor) {
  return {
    id: actor.id,
    submissionId: actor.submissionId,
    userId: actor.userId,
    role: actor.role,
    assignedAt: actor.assignedAt?.toISOString() ?? null,
    revokedAt: actor.revokedAt?.toISOString() ?? null,
  }
}
