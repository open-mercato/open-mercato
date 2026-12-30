import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { defaultLocale, locales, type Locale } from '@open-mercato/shared/lib/i18n/config'
import { getSupportedLocales } from '@open-mercato/shared/lib/i18n/locale-set'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { formatPasswordRequirements, getPasswordPolicy } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import {
  onboardingVerifyConfirmSchema,
  onboardingVerifySchema,
} from '@open-mercato/onboarding/modules/onboarding/data/validators'
import { screenOnboardingJurisdiction } from '@open-mercato/onboarding/modules/onboarding/lib/jurisdiction-screening'
import { resolveVerifyRedirectBaseUrl } from '@open-mercato/onboarding/modules/onboarding/lib/verify-base-url'
import {
  applyLoginCookies,
  applyPreparingCookies,
} from '@open-mercato/onboarding/modules/onboarding/lib/verify-redirects'
import {
  provisionVerifiedOnboardingRequest,
  resolveOnboardingVerifyTokenState,
} from '@open-mercato/onboarding/modules/onboarding/lib/verify-provisioning'
import { runOnboardingIdentity } from '../../lib/tenant-continuation'

const logger = createLogger('onboarding').child({ component: 'verify' })

export const metadata = {
  path: '/onboarding/verify',
  GET: {
    requireAuth: false,
    rateLimit: readEndpointRateLimitConfig('ONBOARDING_VERIFY_READ', {
      points: 20,
      duration: 60,
      blockDuration: 60,
      keyPrefix: 'onboarding-verify-read',
    }),
  },
  POST: {
    requireAuth: false,
    rateLimit: readEndpointRateLimitConfig('ONBOARDING_VERIFY', {
      points: 10,
      duration: 60,
      blockDuration: 60,
      keyPrefix: 'onboarding-verify',
    }),
  },
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
} as const

function jsonNoStore(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

function buildPreparingPath(tenantId: string | null): string {
  return tenantId ? `/onboarding/preparing?tenant=${encodeURIComponent(tenantId)}` : '/onboarding/preparing'
}

function buildLoginPath(tenantId: string): string {
  return `/login?tenant=${encodeURIComponent(tenantId)}`
}

async function createRequestTranslator(rawLocale: string | null) {
  const servedLocale: Locale = rawLocale && getSupportedLocales().includes(rawLocale as Locale)
    ? (rawLocale as Locale)
    : defaultLocale
  const locale = locales.includes(servedLocale) ? servedLocale : defaultLocale
  const dict = await loadDictionary(locale)
  return createFallbackTranslator(dict)
}

export function GET(req: Request) {
  return runOnboardingIdentity(() => handleGet(req))
}

async function handleGet(req: Request) {
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') !== true) {
    return jsonNoStore({ ok: false, error: 'Self-service onboarding is disabled.' }, 404)
  }
  const baseUrlResult = resolveVerifyRedirectBaseUrl(req)
  if (!baseUrlResult.ok) {
    return jsonNoStore({ ok: false, code: baseUrlResult.status, error: baseUrlResult.message }, baseUrlResult.httpStatus)
  }

  const url = new URL(req.url)
  const token = url.searchParams.get('token') ?? ''
  const parsed = onboardingVerifySchema.safeParse({ token })
  if (!parsed.success) {
    const translate = await createRequestTranslator(url.searchParams.get('locale'))
    return jsonNoStore({
      ok: false,
      code: 'invalid',
      error: translate(
        'onboarding.verifyStatus.invalid',
        'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
      ),
    }, 400)
  }

  const translate = await createRequestTranslator(url.searchParams.get('locale'))
  try {
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const resolution = await resolveOnboardingVerifyTokenState(em, parsed.data.token)

    if (resolution.kind === 'invalid') {
      return jsonNoStore({
        ok: false,
        code: 'invalid',
        error: translate(
          'onboarding.verifyStatus.invalid',
          'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
        ),
      }, 400)
    }
    if (resolution.kind === 'preparing') {
      const response = jsonNoStore({
        ok: true,
        status: 'processing',
        tenantId: resolution.tenantId,
        redirectUrl: buildPreparingPath(resolution.tenantId),
      })
      return applyPreparingCookies(response, resolution.tenantId, resolution.requestId)
    }
    if (resolution.kind === 'login') {
      const response = jsonNoStore({
        ok: true,
        status: 'completed',
        tenantId: resolution.tenantId,
        redirectUrl: buildLoginPath(resolution.tenantId),
      })
      return applyLoginCookies(response, resolution.tenantId)
    }

    const screening = await screenOnboardingJurisdiction({
      email: resolution.request.email,
      phase: 'verify',
    })
    if (!screening.allowed) {
      return NextResponse.json(
        { ok: false, error: screening.message },
        { status: screening.status, headers: { ...NO_STORE_HEADERS, ...screening.headers } },
      )
    }

    return jsonNoStore({
      ok: true,
      status: 'pending',
      email: resolution.request.email,
      firstName: resolution.request.firstName,
      lastName: resolution.request.lastName,
      organizationName: resolution.request.organizationName,
    })
  } catch (error) {
    logger.error('Onboarding verification lookup failed', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'onboarding',
      code: isEncryptionUnavailableError(error) ? 'onboarding.verify_encryption_unavailable' : 'onboarding.verify_lookup_failed',
    })
    return jsonNoStore({
      ok: false,
      code: 'error',
      error: translate(
        'onboarding.verifyStatus.error',
        'We could not complete verification. Please try again or contact support.',
      ),
    }, 500)
  }
}

export function POST(req: Request) {
  return runOnboardingIdentity(() => handlePost(req))
}

async function handlePost(req: Request) {
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') !== true) {
    return jsonNoStore({ ok: false, error: 'Self-service onboarding is disabled.' }, 404)
  }

  let payload: unknown
  try {
    payload = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) {
      return jsonNoStore({ ok: false, error: 'payload_too_large' }, 413)
    }
    return jsonNoStore({ ok: false, error: 'Invalid payload' }, 400)
  }

  const rawLocale =
    payload && typeof payload === 'object' && 'locale' in payload && typeof payload.locale === 'string'
      ? payload.locale
      : null
  const translate = await createRequestTranslator(rawLocale)

  const baseUrlResult = resolveVerifyRedirectBaseUrl(req)
  if (!baseUrlResult.ok) {
    return jsonNoStore({ ok: false, code: baseUrlResult.status, error: baseUrlResult.message }, baseUrlResult.httpStatus)
  }

  const passwordRequirements = formatPasswordRequirements(
    getPasswordPolicy(),
    translate,
    'onboarding.password.requirements',
  )

  const parsed = onboardingVerifyConfirmSchema.safeParse(payload)
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    let hasTokenError = false
    for (const issue of parsed.error.issues) {
      const path = issue.path[0]
      if (!path) continue
      const isInvalidText = issue.code === 'custom' || issue.code === 'too_big'
      switch (path) {
        case 'token':
          hasTokenError = true
          break
        case 'firstName':
          if (!fieldErrors.firstName) {
            fieldErrors.firstName = isInvalidText
              ? translate(
                  'onboarding.errors.firstNameInvalid',
                  'Enter a valid first name without links, domains, email addresses, or control characters.',
                )
              : translate('onboarding.errors.firstNameRequired', 'First name is required.')
          }
          break
        case 'lastName':
          if (!fieldErrors.lastName) {
            fieldErrors.lastName = isInvalidText
              ? translate(
                  'onboarding.errors.lastNameInvalid',
                  'Enter a valid last name without links, domains, email addresses, or control characters.',
                )
              : translate('onboarding.errors.lastNameRequired', 'Last name is required.')
          }
          break
        case 'organizationName':
          if (!fieldErrors.organizationName) {
            fieldErrors.organizationName = isInvalidText
              ? translate(
                  'onboarding.errors.organizationNameInvalid',
                  'Enter a valid organization name without links, domains, email addresses, or control characters.',
                )
              : translate('onboarding.errors.organizationNameRequired', 'Organization name is required.')
          }
          break
        case 'password':
          if (!fieldErrors.password) {
            fieldErrors.password = translate(
              'onboarding.errors.passwordRequired',
              'Password must meet the requirements: {requirements}.',
              { requirements: passwordRequirements },
            )
          }
          break
        case 'confirmPassword':
          if (!fieldErrors.confirmPassword) {
            fieldErrors.confirmPassword = translate('onboarding.errors.passwordMismatch', 'Passwords must match.')
          }
          break
        default:
          break
      }
    }
    if (hasTokenError && Object.keys(fieldErrors).length === 0) {
      return jsonNoStore({
        ok: false,
        code: 'invalid',
        error: translate(
          'onboarding.verifyStatus.invalid',
          'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
        ),
      }, 400)
    }
    return jsonNoStore({
      ok: false,
      error: translate('onboarding.form.genericError', 'Please check the form and try again.'),
      fieldErrors,
    }, 400)
  }

  try {
    const container = await createRequestContainer()
    const em = container.resolve('em') as EntityManager
    const resolution = await resolveOnboardingVerifyTokenState(em, parsed.data.token)

    if (resolution.kind === 'invalid') {
      return jsonNoStore({
        ok: false,
        code: 'invalid',
        error: translate(
          'onboarding.verifyStatus.invalid',
          'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
        ),
      }, 400)
    }
    if (resolution.kind === 'preparing') {
      const response = jsonNoStore({
        ok: true,
        tenantId: resolution.tenantId,
        redirectUrl: buildPreparingPath(resolution.tenantId),
      })
      return applyPreparingCookies(response, resolution.tenantId, resolution.requestId)
    }
    if (resolution.kind === 'login') {
      const response = jsonNoStore({
        ok: true,
        tenantId: resolution.tenantId,
        redirectUrl: buildLoginPath(resolution.tenantId),
      })
      return applyLoginCookies(response, resolution.tenantId)
    }

    const screening = await screenOnboardingJurisdiction({
      email: resolution.request.email,
      phase: 'verify',
    })
    if (!screening.allowed) {
      return NextResponse.json(
        { ok: false, error: screening.message },
        { status: screening.status, headers: { ...NO_STORE_HEADERS, ...screening.headers } },
      )
    }

    const outcome = await provisionVerifiedOnboardingRequest({
      container,
      em,
      req,
      request: resolution.request,
      confirmedDetails: {
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        organizationName: parsed.data.organizationName,
      },
      password: parsed.data.password,
    })

    switch (outcome.kind) {
      case 'invalid':
        return jsonNoStore({
          ok: false,
          code: 'invalid',
          error: translate(
            'onboarding.verifyStatus.invalid',
            'The verification link is invalid or expired. Submit the onboarding form again to receive a new link.',
          ),
        }, 400)
      case 'already_exists':
        return jsonNoStore({
          ok: false,
          code: 'already_exists',
          error: translate(
            'onboarding.verifyStatus.alreadyExists',
            'We already have an account with this email. Try signing in or resetting your password.',
          ),
        }, 409)
      case 'error':
        return jsonNoStore({
          ok: false,
          code: 'error',
          error: translate(
            'onboarding.verifyStatus.error',
            'We could not complete verification. Please try again or contact support.',
          ),
        }, 500)
      case 'login': {
        const response = jsonNoStore({
          ok: true,
          tenantId: outcome.tenantId,
          redirectUrl: buildLoginPath(outcome.tenantId),
        })
        return applyLoginCookies(response, outcome.tenantId)
      }
      case 'preparing': {
        const response = jsonNoStore({
          ok: true,
          tenantId: outcome.tenantId,
          redirectUrl: buildPreparingPath(outcome.tenantId),
        })
        return applyPreparingCookies(response, outcome.tenantId, outcome.requestId)
      }
    }
  } catch (error) {
    logger.error('Onboarding verification failed', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'onboarding',
      code: isEncryptionUnavailableError(error) ? 'onboarding.verify_encryption_unavailable' : 'onboarding.verify_failed',
    })
    return jsonNoStore({
      ok: false,
      code: 'error',
      error: translate(
        'onboarding.verifyStatus.error',
        'We could not complete verification. Please try again or contact support.',
      ),
    }, 500)
  }
}

const onboardingTag = 'Onboarding'

const verifyGetSuccessSchema = z.union([
  z.object({
    ok: z.literal(true),
    status: z.literal('pending'),
    email: z.string().email(),
    firstName: z.string(),
    lastName: z.string(),
    organizationName: z.string(),
  }),
  z.object({
    ok: z.literal(true),
    status: z.enum(['processing', 'completed']),
    tenantId: z.string().nullable(),
    redirectUrl: z.string(),
  }),
])

const verifyPostSuccessSchema = z.object({
  ok: z.literal(true),
  tenantId: z.string().nullable(),
  redirectUrl: z.string(),
})

const verifyErrorSchema = z.object({
  ok: z.literal(false),
  code: z.string().optional(),
  error: z.string(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

const verifyGetDoc: OpenApiMethodDoc = {
  summary: 'Inspect onboarding verification token',
  description: 'Returns the pending onboarding profile details for confirmation by the verified email owner, or a redirect URL when workspace provisioning has already started or completed.',
  tags: [onboardingTag],
  query: z.object({
    token: onboardingVerifySchema.shape.token,
    locale: z.string().min(2).max(10).optional(),
  }),
  responses: [
    { status: 200, description: 'Verification token state resolved.', schema: verifyGetSuccessSchema },
  ],
  errors: [
    { status: 400, description: 'Invalid, expired, or disallowed-origin verification token.', schema: verifyErrorSchema },
    { status: 403, description: 'Pending verification blocked by operator jurisdiction screening policy.', schema: verifyErrorSchema },
    { status: 404, description: 'Self-service onboarding disabled.', schema: verifyErrorSchema },
    { status: 429, description: 'Too many verification lookup attempts from this IP.', schema: rateLimitErrorSchema },
    { status: 500, description: 'Verification origin configuration missing.', schema: verifyErrorSchema },
    { status: 503, description: 'Jurisdiction screening policy is misconfigured or unavailable.', schema: verifyErrorSchema },
  ],
}

const verifyPostDoc: OpenApiMethodDoc = {
  summary: 'Complete onboarding verification and create workspace',
  description: 'Confirms the verified email owner\'s profile details and chosen password, provisions the tenant, organization, and admin user, sets the preparation status cookie, and returns the workspace preparation redirect URL.',
  tags: [onboardingTag],
  requestBody: {
    contentType: 'application/json',
    schema: onboardingVerifyConfirmSchema,
    description: 'Verification token, owner-confirmed profile and organization details, and new admin password.',
  },
  responses: [
    { status: 200, description: 'Workspace provisioned or already in progress.', schema: verifyPostSuccessSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed or token is invalid/expired.', schema: verifyErrorSchema },
    { status: 403, description: 'Pending verification blocked by operator jurisdiction screening policy.', schema: verifyErrorSchema },
    { status: 404, description: 'Self-service onboarding disabled.', schema: verifyErrorSchema },
    { status: 409, description: 'An account with this email already exists.', schema: verifyErrorSchema },
    { status: 413, description: 'Request body exceeds 1 MiB.', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 429, description: 'Too many verification attempts from this IP.', schema: rateLimitErrorSchema },
    { status: 500, description: 'Provisioning failed.', schema: verifyErrorSchema },
    { status: 503, description: 'Jurisdiction screening policy is misconfigured or unavailable.', schema: verifyErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: onboardingTag,
  summary: 'Onboarding verification confirmation',
  methods: {
    GET: verifyGetDoc,
    POST: verifyPostDoc,
  },
}
