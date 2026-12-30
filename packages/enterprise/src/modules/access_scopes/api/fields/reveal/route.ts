import { NextResponse } from 'next/server'
import { z } from 'zod'
import { buildAccessSubject } from '@open-mercato/shared/lib/access'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { checkRateLimit, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import {
  ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES,
  accessScopeFieldRevealResponseSchema,
  accessScopeFieldRevealSchema,
} from '../../../data/validators'
import { resolveAccessSubjectPrincipalId } from '../../../lib/principal'
import { revealField } from '../../../services/fieldReveal'

export const metadata = {
  POST: { requireAuth: true },
}

const FIELD_REVEAL_RATE_LIMIT = readEndpointRateLimitConfig('ACCESS_SCOPES_FIELD_REVEAL', {
  points: 30,
  duration: 60,
  keyPrefix: 'access-scopes-field-reveal',
})

const ERROR_MESSAGES: Record<string, { key: string; fallback: string }> = {
  [ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.denied]: {
    key: 'access_scopes.errors.fieldRevealDenied',
    fallback: 'You cannot reveal this field.',
  },
  [ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.notProtected]: {
    key: 'access_scopes.errors.fieldNotProtected',
    fallback: 'This field is not protected by a field policy.',
  },
  [ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.notRevealable]: {
    key: 'access_scopes.errors.fieldNotRevealable',
    fallback: 'This value is computed from other fields and cannot be revealed.',
  },
  [ACCESS_SCOPE_FIELD_REVEAL_ERROR_CODES.auditUnavailable]: {
    key: 'access_scopes.errors.fieldRevealAuditUnavailable',
    fallback: 'Could not record the field reveal audit event.',
  },
}

export async function POST(req: Request) {
  const auth = await getAuthFromRequest(req)
  const { translate } = await resolveTranslations()
  const subject = buildAccessSubject({ auth, requiredFeatures: [] })
  if (!auth?.tenantId || !subject) {
    return NextResponse.json({ error: translate('access_scopes.errors.tenantRequired', 'Tenant context is required.') }, { status: 400 })
  }
  const parsed = accessScopeFieldRevealSchema.safeParse(await readJsonSafe(req, {}))
  if (!parsed.success) {
    return NextResponse.json({ error: translate('access_scopes.errors.invalidFieldReveal', 'Choose a record and a field to reveal.') }, { status: 400 })
  }
  const container = await createRequestContainer()
  const rateLimiter = tryResolve<RateLimiterService>(container, 'rateLimiterService')
  if (rateLimiter) {
    const limited = await checkRateLimit(
      rateLimiter,
      FIELD_REVEAL_RATE_LIMIT,
      `${subject.tenantId}:${resolveAccessSubjectPrincipalId(subject)}`,
      translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      { failClosed: true },
    )
    if (limited) return limited
  }
  const outcome = await revealField(container, subject, parsed.data)
  if (!outcome.ok) {
    if (outcome.status === 404) {
      return NextResponse.json({ error: translate('access_scopes.errors.recordNotFound', 'Record not found.') }, { status: 404 })
    }
    const message = outcome.code ? ERROR_MESSAGES[outcome.code] : null
    return NextResponse.json({
      error: message ? translate(message.key, message.fallback) : translate('access_scopes.errors.fieldRevealDenied', 'You cannot reveal this field.'),
      code: outcome.code,
    }, { status: outcome.status })
  }
  return NextResponse.json(
    {
      entityId: parsed.data.entityId,
      recordId: parsed.data.recordId,
      field: outcome.field,
      value: outcome.value,
      revealRequiresAction: outcome.revealRequiresAction,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}

const errorSchema = z.object({ error: z.string(), code: z.string().nullable().optional() })

export const openApi: OpenApiRouteDoc = {
  tag: 'Access Scopes',
  summary: 'Reveal a protected field value',
  methods: {
    POST: {
      summary: 'Return the plain value of a masked or hidden field',
      description: 'Returns the stored (decrypted) value of a field protected by a field policy when the caller can read the record (row access with the record type read feature) and holds a reveal feature of the policy (`access_scopes.fields.<entityId>.<field>.reveal` or a declared one) in the record company. Policies with `revealRequiresAction` keep the value masked in lists even for holders; this call is the explicit reveal. Every reveal of a masked or hidden field emits the persistent `access_scopes.field.revealed` audit event (who, record and field, never the value). Derived fields cannot be revealed. Rate limited per user (`RATE_LIMIT_ACCESS_SCOPES_FIELD_REVEAL_*`).',
      requestBody: { contentType: 'application/json', schema: accessScopeFieldRevealSchema },
      responses: [
        { status: 200, description: 'Plain value of the field', schema: accessScopeFieldRevealResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Missing tenant context or invalid body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'No reveal feature in the record company (ACCESS_SCOPE_FIELD_REVEAL_DENIED)', schema: errorSchema },
        { status: 404, description: 'Record not found or not readable', schema: errorSchema },
        { status: 422, description: 'Field not protected (ACCESS_SCOPE_FIELD_NOT_PROTECTED) or derived (ACCESS_SCOPE_FIELD_NOT_REVEALABLE)', schema: errorSchema },
        { status: 429, description: 'Too many reveals', schema: errorSchema },
        { status: 503, description: 'Reveal audit event could not be recorded (ACCESS_SCOPE_FIELD_REVEAL_AUDIT_UNAVAILABLE)', schema: errorSchema },
      ],
    },
  },
}
