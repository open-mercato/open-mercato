import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeOkErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { sendEmail } from '@open-mercato/shared/lib/email/send'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import FeedbackEmail from '@open-mercato/onboarding/modules/onboarding/emails/FeedbackEmail'
import { checkAuthRateLimit } from '@open-mercato/core/modules/auth/lib/rateLimitCheck'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import type { OpenApiMethodDoc, OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const logger = createLogger('onboarding').child({ component: 'demo-feedback' })

const demoFeedbackIpRateLimitConfig = readEndpointRateLimitConfig('DEMO_FEEDBACK_IP', {
  points: 5, duration: 300, blockDuration: 300, keyPrefix: 'demo-feedback-ip',
})

export const metadata = {
  path: '/onboarding/demo-feedback',
  POST: {
    requireAuth: false,
  },
}

const feedbackSchema = z.object({
  email: z.string().email(),
  message: z.string().max(5000).optional().default(''),
  termsAccepted: z.literal(true),
  marketingConsent: z.boolean().optional().default(false),
})

export async function POST(req: Request) {
  if (!parseBooleanWithDefault(process.env.DEMO_MODE, true)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({
      ok: false,
      error: translate('demoFeedback.errors.disabled', 'Feedback is unavailable because demo mode is disabled.'),
    }, { status: 404 })
  }

  const { error: rateLimitError } = await checkAuthRateLimit({
    req,
    ipConfig: demoFeedbackIpRateLimitConfig,
  })
  if (rateLimitError) return rateLimitError

  let payload: unknown
  try {
    payload = await readPublicRequestJson(req)
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ ok: false, error: 'payload_too_large' }, { status: 413 })
    return NextResponse.json({ ok: false, error: 'Invalid payload' }, { status: 400 })
  }

  const parsed = feedbackSchema.safeParse(payload)
  if (!parsed.success) {
    return NextResponse.json({ ok: false, error: 'Please check the form and try again.' }, { status: 400 })
  }

  const { email, message, marketingConsent } = parsed.data
  const adminEmail = process.env.ADMIN_EMAIL?.trim()
  if (!adminEmail) {
    logger.warn('ADMIN_EMAIL is unset; skipping demo feedback notification')
    return NextResponse.json({ ok: true })
  }

  // Load-bearing despite the discarded result: building the request container is what runs
  // `communication_channels`' DI registration, and that is the only caller of
  // `registerEmailTransport`. Without it `sendEmail` below finds no registered transport and
  // throws `EMAIL_TRANSPORT_NOT_CONFIGURED`. This route is the one `sendEmail` call site with no
  // container of its own, so the dependency has to be satisfied explicitly here.
  await createRequestContainer()

  const marketingText = marketingConsent ? 'Marketing consent: Yes' : 'Marketing consent: No'

  const adminCopy = {
    preview: `Demo feedback from ${email}`,
    heading: 'New demo feedback',
    body: `${email} submitted a feedback/contact request from the demo environment.`,
    senderEmailLabel: 'From email:',
    senderEmail: email,
    messageLabel: 'Message:',
    message: message || '(no message provided)',
    marketingConsent: marketingText,
    footer: 'Open Mercato \u00b7 Demo feedback',
  }

  try {
    await sendEmail({
      to: adminEmail,
      subject: `Demo feedback from ${email}`,
      react: FeedbackEmail({ copy: adminCopy }),
    })
  } catch (err) {
    logger.error('Admin email failed', { err })
    return NextResponse.json({ ok: false, error: 'Failed to send feedback. Please try again.' }, { status: 502 })
  }

  return NextResponse.json({ ok: true })
}

export default POST

const feedbackTag = 'Demo'

const feedbackPostDoc: OpenApiMethodDoc = {
  summary: 'Submit demo feedback',
  description: 'Sends a feedback/contact request from the demo environment to the configured admin.',
  tags: [feedbackTag],
  requestBody: {
    contentType: 'application/json',
    schema: feedbackSchema,
    description: 'Feedback form payload.',
  },
  responses: [
    { status: 200, description: 'Feedback sent successfully.' },
    { status: 404, description: 'Demo feedback is disabled unless demo mode is enabled.' },
  ],
  errors: [{ status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeOkErrorSchema }],
}

export const openApi: OpenApiRouteDoc = {
  tag: feedbackTag,
  summary: 'Demo feedback submission',
  methods: {
    POST: feedbackPostDoc,
  },
}
