import { NextResponse } from 'next/server'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CheckoutLink } from '../../../data/entities'
import { checkoutPublicSlugSchema } from '../../../data/validators'
import { CHECKOUT_ENTITY_IDS } from '../../../lib/constants'
import { resolveCheckoutPublicCustomFields } from '../../../lib/customFields'
import { checkoutPublicViewRateLimitConfig, enforceCheckoutRateLimit } from '../../../lib/rateLimiter'
import { handleCheckoutRouteError, readCheckoutAccessCookie, requirePreviewContext } from '../../helpers'
import {
  isCheckoutLinkPublic,
  resolveLoadedCheckoutCustomFields,
  serializePublicPayLink,
  verifyCheckoutAccessToken,
} from '../../../lib/utils'
import { checkoutTag } from '../../openapi'

export const metadata = {
  path: '/checkout/pay/[slug]',
  GET: { requireAuth: false },
}

export async function GET(req: Request, { params }: { params: Promise<{ slug: string }> | { slug: string } }) {
  try {
    const resolvedParams = await params
    const parsedSlug = checkoutPublicSlugSchema.safeParse(resolvedParams.slug)
    const url = new URL(req.url)
    const previewRequested = url.searchParams.get('preview') === 'true'
    const previewContext = previewRequested ? await requirePreviewContext(req) : null
    const container = previewContext?.container ?? await createRequestContainer()
<<<<<<< HEAD
=======
    const previewScope = previewContext ? {
      tenantId: previewContext.auth.tenantId,
      organizationId: previewContext.auth.orgId,
    } : undefined
    let linkLookup: Promise<CheckoutLink | null> | undefined
    const loadLink = () => linkLookup ??= parsedSlug.success
      ? findOneWithDecryption(container.resolve('em'), CheckoutLink, {
        slug: parsedSlug.data,
        deletedAt: null,
        ...previewScope,
      }, undefined, previewScope)
      : Promise.resolve(null)
>>>>>>> ca6fb5ea83 (fix(forms, checkout, attachments, sso): reject malformed anonymous input and redact forms runtime errors (#13973) (#14575))
    if (!previewRequested) {
      // Fail-open: this endpoint is read-only.
      const rateLimitResponse = await enforceCheckoutRateLimit({
        req,
        container,
        config: checkoutPublicViewRateLimitConfig,
        namespace: 'checkout-public-view',
        errorMessage: 'Too many checkout page requests. Please try again later.',
        posture: 'fail-open',
      })
      if (rateLimitResponse) return rateLimitResponse
    }
    const em = container.resolve('em')
    const previewScope = previewContext ? {
      tenantId: previewContext.auth.tenantId,
      organizationId: previewContext.auth.orgId,
    } : undefined
    const link = await findOneWithDecryption(em, CheckoutLink, {
      slug: resolvedParams.slug,
      deletedAt: null,
      ...previewScope,
    }, undefined, previewScope)
    if (!link || (!previewRequested && !isCheckoutLinkPublic(link.status))) {
      return NextResponse.json({ error: 'Payment link not found' }, { status: 404 })
    }
    const available = link.maxCompletions == null
      ? true
      : (link.completionCount + link.activeReservationCount) < link.maxCompletions
    const token = readCheckoutAccessCookie(req)
    const passwordVerified = previewRequested || !link.passwordHash || verifyCheckoutAccessToken(token, link.slug, {
      linkId: link.id,
      sessionVersion: link.passwordHash,
    })
    if (!passwordVerified) {
      return NextResponse.json({
        requiresPassword: true,
        title: link.title ?? link.name,
      })
    }
    const customValues = await loadCustomFieldValues({
      em,
      entityId: CHECKOUT_ENTITY_IDS.link,
      recordIds: [link.id],
      tenantIdByRecord: { [link.id]: link.tenantId },
      organizationIdByRecord: { [link.id]: link.organizationId },
    })
    const normalizedCustomValues = resolveLoadedCheckoutCustomFields(customValues[link.id])
    const publicCustomFields = await resolveCheckoutPublicCustomFields({
      em,
      entityId: CHECKOUT_ENTITY_IDS.link,
      tenantId: link.tenantId,
      organizationId: link.organizationId,
      customFieldsetCode: link.customFieldsetCode ?? null,
      customValues: normalizedCustomValues,
      displayCustomFieldsOnPage: link.displayCustomFieldsOnPage,
    })
    return NextResponse.json({
      ...serializePublicPayLink(link),
      publicCustomFields,
      available: previewRequested ? false : available,
      remainingUses: link.maxCompletions == null
        ? null
        : Math.max(0, link.maxCompletions - link.completionCount - link.activeReservationCount),
      requiresPassword: false,
      preview: previewRequested,
    })
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

export const openApi = {
  tags: [checkoutTag],
}

export default GET
