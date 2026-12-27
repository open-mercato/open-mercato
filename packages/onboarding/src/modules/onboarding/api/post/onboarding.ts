import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runWithSealedReadsKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { getSecurityEmailBaseUrl, mapSecurityEmailUrlError } from '@open-mercato/shared/lib/url'
import { loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { defaultLocale, locales, type Locale } from '@open-mercato/shared/lib/i18n/config'
import { getSupportedLocales } from '@open-mercato/shared/lib/i18n/locale-set'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { onboardingStartSchema } from '@open-mercato/onboarding/modules/onboarding/data/validators'
import { screenOnboardingJurisdiction } from '@open-mercato/onboarding/modules/onboarding/lib/jurisdiction-screening'
import { OnboardingService } from '@open-mercato/onboarding/modules/onboarding/lib/service'
import { resolveOnboardingLegalEntity, resolveOnboardingTermsSnapshot } from '@open-mercato/onboarding/modules/onboarding/lib/optionalLegalServices'
import { renderOnboardingMarketingLabel } from '../../lib/marketing-label'
import {
  claimExistingAccountNoticeWindow,
  releaseExistingAccountNoticeWindow,
} from '@open-mercato/onboarding/modules/onboarding/lib/existing-account-notice'
import { enqueueOnboardingSignupEmail } from '@open-mercato/onboarding/modules/onboarding/lib/signup-email-queue'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { runWithContainerWritePin } from '@open-mercato/shared/lib/encryption/writeKeyPin'
import { resolveEncryptionKeyId } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('onboarding').child({ component: 'start' })
const ONBOARDING_REQUEST_KEY_ID = resolveEncryptionKeyId('onboarding:onboarding_request', 'system', null)

export const metadata = {
  path: '/onboarding/onboarding',
  POST: {
    requireAuth: false,
    rateLimit: readEndpointRateLimitConfig('ONBOARDING', {
      points: 10,
      duration: 60,
      blockDuration: 60,
      keyPrefix: 'onboarding',
    }),
  },
}

export async function POST(req: Request) {
  if (parseBooleanToken(process.env.SELF_SERVICE_ONBOARDING_ENABLED ?? '') !== true) {
    return NextResponse.json({ ok: false, error: 'Self-service onboarding is disabled.' }, { status: 404 })
  }
  let payload: unknown
  try {
    payload = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    return NextResponse.json({ ok: false, error: 'Invalid payload' }, { status: 400 })
  }

  const rawLocale =
    payload && typeof payload === 'object' && 'locale' in payload && typeof payload.locale === 'string'
      ? payload.locale
      : null
  const servedLocale: Locale = rawLocale && getSupportedLocales().includes(rawLocale as Locale)
    ? (rawLocale as Locale)
    : defaultLocale
  const locale = locales.includes(servedLocale) ? servedLocale : defaultLocale
  const dict = await loadDictionary(locale)
  const translate = createFallbackTranslator(dict)

  const parsed = onboardingStartSchema.safeParse(payload)
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const path = issue.path[0]
      if (!path) continue
      const isInvalidText = issue.code === 'custom' || issue.code === 'too_big'
      switch (path) {
        case 'email':
          if (!fieldErrors.email) {
            fieldErrors.email = translate('onboarding.errors.emailInvalid', 'Enter a valid work email.')
          }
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
        case 'termsAccepted':
          if (!fieldErrors.termsAccepted) {
            fieldErrors.termsAccepted = translate('onboarding.form.termsRequired', 'Please accept the terms to continue.')
          }
          break
        default:
          break
      }
    }
    return NextResponse.json({
      ok: false,
      error: translate('onboarding.form.genericError', 'Please check the form and try again.'),
      fieldErrors,
    }, { status: 400 })
  }

  const screening = await screenOnboardingJurisdiction({
    email: parsed.data.email,
    phase: 'signup',
  })
  if (!screening.allowed) {
    return NextResponse.json(
      { ok: false, error: screening.message },
      { status: screening.status, headers: screening.headers },
    )
  }

  // An unauthenticated caller must not be able to tell whether the submitted address
  // already has an account (#5505), so every accepted submission answers with this exact
  // body and a caller-visible email failure looks the same on both branches.
  const acceptedResponse = () => NextResponse.json({ ok: true, email: parsed.data.email })
  const emailSendFailedResponse = () => NextResponse.json({
    ok: false,
    error: translate(
      'onboarding.errors.emailSendFailed',
      'We could not send the verification email. Please try again or contact support.',
    ),
  }, { status: 502 })

  try {
    const container = await createRequestContainer()
    const em = (container.resolve('em') as EntityManager)

    let renderedMarketingLabel: string | undefined
    if (parsed.data.marketingConsent) {
      const legalEntity = await resolveOnboardingLegalEntity(container, req.headers)
      const marketingTranslate = servedLocale === locale
        ? translate
        : createFallbackTranslator(await loadDictionary(servedLocale))
      renderedMarketingLabel = renderOnboardingMarketingLabel(marketingTranslate, legalEntity).text
      if (parsed.data.marketingLabelText !== undefined && parsed.data.marketingLabelText !== renderedMarketingLabel) {
        const error = translate('onboarding.errors.marketingLabelMismatch', 'The marketing consent wording has changed. Reload the page and review it before submitting.')
        return NextResponse.json({ ok: false, error, fieldErrors: { marketingConsent: error } }, { status: 400 })
      }
    }

    // Resolved before the account lookup so a misconfigured APP_URL fails the same way for
    // both branches instead of becoming a second way to probe for an existing account.
    try {
      getSecurityEmailBaseUrl(req)
    } catch (error) {
      const mapped = mapSecurityEmailUrlError(error, {
        scope: 'onboarding.start',
        configMessage: 'Self-service onboarding is not configured.',
      })
      if (mapped) return NextResponse.json({ ok: false, error: mapped.body.error }, { status: mapped.status })
      throw error
    }

    return await runWithContainerWritePin(container, ONBOARDING_REQUEST_KEY_ID, async () => {
      const existingUser = await runWithSealedReadsKept(() => findOneWithDecryption(em, User, {
        deletedAt: null,
        $or: [
          { email: parsed.data.email },
          { emailHash: { $in: lookupHashCandidates(parsed.data.email) } },
        ],
      }))
      if (existingUser) {
        // Signup collects no password (the verified email owner sets it on the verify step),
        // so neither branch performs password hashing and outbound mail is queued out of band (#5693, #13918).
        // Never create an onboarding request for an address that already has an account —
        // the submitter's name and organization must not reach the account owner's inbox.
        // The neutral notice is queued out of band with userId + trusted scope only, and
        // the worker always renders it in the instance default locale.
        const noticeClaim = await claimExistingAccountNoticeWindow({
          container,
          em,
          email: parsed.data.email,
        })
        if (noticeClaim.outcome === 'throttled') {
          return acceptedResponse()
        }
        try {
          await enqueueOnboardingSignupEmail({
            kind: 'existing-account-notice',
            userId: existingUser.id,
            tenantId: existingUser.tenantId ?? null,
            organizationId: existingUser.organizationId ?? null,
            requestedAt: noticeClaim.claimedAt.toISOString(),
          })
        } catch (err) {
          if (noticeClaim.claimedInDb) {
            await releaseExistingAccountNoticeWindow({
              container,
              em,
              email: parsed.data.email,
              claimedAt: noticeClaim.claimedAt,
            })
          }
          logger.error('Existing account notice email enqueue failed', { err })
          getTelemetryRuntime()?.reportError(err, {
            module: 'onboarding',
            code: 'onboarding.start_email_enqueue_failed',
          })
          return emailSendFailedResponse()
        }
        return acceptedResponse()
      }

      const service = new OnboardingService(em)
      const termsSnapshot = await resolveOnboardingTermsSnapshot(container, {
        headers: req.headers,
        locale: servedLocale,
      })
      let request
      try {
        const result = await service.createOrUpdateRequest(
          { ...parsed.data, locale: parsed.data.marketingConsent ? servedLocale : parsed.data.locale },
          { termsSnapshot, renderedMarketingLabel },
        )
        request = result.request
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('PENDING_REQUEST:')) {
          // The pending-request window is an anti-spam throttle, not a caller-visible state:
          // reporting it would let two probes rebuild the enumeration oracle, because the
          // window only ever exists for an address that has no account.
          logger.info('Onboarding request throttled by pending verification')
          return acceptedResponse()
        }
        throw err
      }

      const requestedAt = (request.lastEmailSentAt ?? new Date()).toISOString()
      try {
        await enqueueOnboardingSignupEmail({
          kind: 'verification',
          requestId: request.id,
          locale,
          requestedAt,
        })
      } catch (err) {
        await service.clearLastEmailSent(request)
        logger.error('Verification email enqueue failed', { err })
        getTelemetryRuntime()?.reportError(err, {
          module: 'onboarding',
          code: 'onboarding.start_email_enqueue_failed',
        })
        return emailSendFailedResponse()
      }

      const adminEmail = process.env.ADMIN_EMAIL?.trim()
      if (!adminEmail) {
        logger.warn('ADMIN_EMAIL is unset; skipping self-service onboarding notification')
      } else {
        try {
          await enqueueOnboardingSignupEmail({
            kind: 'admin-notification',
            requestId: request.id,
            locale,
            requestedAt,
          })
        } catch (err) {
          logger.error('Admin email enqueue failed', { err })
          getTelemetryRuntime()?.reportError(err, {
            module: 'onboarding',
            code: 'onboarding.admin_email_enqueue_failed',
          })
        }
      }

      return acceptedResponse()
    })
  } catch (error) {
    logger.error('Onboarding start failed', { err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'onboarding',
      code: isEncryptionUnavailableError(error) ? 'onboarding.start_encryption_unavailable' : 'onboarding.start_failed',
    })
    return NextResponse.json({
      ok: false,
      error: translate('onboarding.form.genericError', 'Something went wrong. Please try again later.'),
    }, { status: 500 })
  }
}

export default POST

const onboardingTag = 'Onboarding'

const onboardingSuccessSchema = z.object({
  ok: z.literal(true),
  email: z.string().email(),
})

const onboardingErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  fieldErrors: z.record(z.string(), z.string()).optional(),
})

const onboardingPostDoc: OpenApiMethodDoc = {
  summary: 'Submit onboarding request',
  description: 'Accepts a self-service onboarding form submission (without collecting a password — password selection happens after email verification) and queues outbound verification and admin notification emails. The response never reveals whether the submitted address already has an account: an address that does receives a queued out-of-band notice email instead of a verification link, and the caller sees the same accepted response either way (and the same 502 error if enqueueing fails). Outbound mail delivery is decoupled from the HTTP request via the `onboarding-signup-email` queue and neither branch runs password hashing, removing the SMTP latency and bcrypt cost timing channels (minor database write-path and lookup differences may remain, so this endpoint does not claim strict constant-time responses). The per-address ten-minute anti-spam window on the existing-account notice is persisted in Postgres (`onboarding_existing_account_notices`), so it is shared across replicas and enforced even when rate limiting is disabled; if the throttle store errors, the notice fails open to preserve HTTP response parity.',
  tags: [onboardingTag],
  requestBody: {
    contentType: 'application/json',
    schema: onboardingStartSchema,
    description: 'Onboarding form payload with contact and organization information. When opting into marketing, optional marketingLabelText must match the server-rendered wording for the locale and controller.',
  },
  responses: [
    { status: 200, description: 'Onboarding request accepted. Returned for a new address, for an address that already has an account, and for a submission inside the pending-verification window.', schema: onboardingSuccessSchema },
  ],
  errors: [
    { status: 400, description: 'Validation failed', schema: onboardingErrorSchema },
    { status: 403, description: 'Signup blocked by operator jurisdiction screening policy', schema: onboardingErrorSchema },
    { status: 404, description: 'Self-service onboarding disabled', schema: onboardingErrorSchema },
    { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema },
    { status: 429, description: 'Too many onboarding submissions from this IP', schema: rateLimitErrorSchema },
    { status: 500, description: 'Unexpected server error', schema: onboardingErrorSchema },
    { status: 502, description: 'Outbound email could not be queued for delivery', schema: onboardingErrorSchema },
    { status: 503, description: 'Jurisdiction screening policy is misconfigured or unavailable', schema: onboardingErrorSchema },
  ],
}

export const openApi: OpenApiRouteDoc = {
  tag: onboardingTag,
  summary: 'Self-service onboarding submission',
  methods: {
    POST: onboardingPostDoc,
  },
}
