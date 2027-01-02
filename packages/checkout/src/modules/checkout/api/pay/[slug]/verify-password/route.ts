import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestJson,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CheckoutLink } from '../../../../data/entities'
import { CHECKOUT_PASSWORD_COOKIE } from '../../../../lib/constants'
import { checkoutPublicSlugSchema, publicPasswordVerifySchema } from '../../../../data/validators'
import { handleCheckoutRouteError } from '../../../helpers'
import {
  isCheckoutLinkPublic,
  signCheckoutAccessToken,
  verifyCheckoutPassword,
} from '../../../../lib/utils'
import { checkoutPasswordRateLimitConfig, enforceCheckoutRateLimit } from '../../../../lib/rateLimiter'
import {
  RATE_LIMIT_UNAVAILABLE_FALLBACK,
  RATE_LIMIT_UNAVAILABLE_KEY,
  rateLimitErrorSchema,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { checkoutTag } from '../../../openapi'

export const metadata = {
  path: '/checkout/pay/[slug]/verify-password',
  POST: { requireAuth: false },
}

export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> | { slug: string } }) {
  try {
    const resolvedParams = await params
    const parsedSlug = checkoutPublicSlugSchema.safeParse(resolvedParams.slug)
    const container = await createRequestContainer()
    let linkLookup: Promise<CheckoutLink | null> | undefined
    const loadLink = () => linkLookup ??= parsedSlug.success
      ? findOneWithDecryption(container.resolve('em'), CheckoutLink, {
        slug: parsedSlug.data,
        deletedAt: null,
      })
      : Promise.resolve(null)
    const { translate } = await resolveTranslations()
    // Fail-closed: an unenforced limit allows password brute force.
    const rateLimitResponse = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutPasswordRateLimitConfig,
      namespace: 'checkout-password',
      checkoutSlug: resolvedParams.slug,
      errorMessage: translate(
        'checkout.payPage.errors.tooManyPasswordAttempts',
        'Too many password attempts. Please try again later.',
      ),
      unavailableMessage: translate(RATE_LIMIT_UNAVAILABLE_KEY, RATE_LIMIT_UNAVAILABLE_FALLBACK),
      posture: 'fail-closed',
      resolveResource: async () => {
        const link = await loadLink()
        return link && isCheckoutLinkPublic(link.status) && link.passwordHash ? link : null
      },
    })
    if (rateLimitResponse) return rateLimitResponse
    const body = publicPasswordVerifySchema.parse(await readPublicRequestJson(req).catch((error: unknown) => {
      if (error instanceof PublicRequestBodyTooLargeError) throw error
      return {}
    }))
    const link = await loadLink()
    if (!link || !isCheckoutLinkPublic(link.status) || !link.passwordHash) {
      return NextResponse.json({ error: 'checkout.payPage.errors.password' }, { status: 401 })
    }
    const ok = await verifyCheckoutPassword(body.password, link.passwordHash)
    if (!ok) {
      return NextResponse.json({ error: 'checkout.payPage.errors.password' }, { status: 401 })
    }
    const response = NextResponse.json({ ok: true })
    response.cookies.set(CHECKOUT_PASSWORD_COOKIE, signCheckoutAccessToken(link.slug, {
      linkId: link.id,
      sessionVersion: link.passwordHash,
    }), {
      httpOnly: true,
      secure: true,
      sameSite: 'strict',
      path: '/',
      maxAge: 60 * 60,
    })
    return response
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    return handleCheckoutRouteError(error)
  }
}

export const openApi = {
  tags: [checkoutTag],
  methods: {
    POST: {
      errors: [
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 429, description: 'Too many password attempts', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiting could not be enforced, so the attempt was rejected', schema: rateLimitErrorSchema },
      ],
    },
  },
}

export default POST
