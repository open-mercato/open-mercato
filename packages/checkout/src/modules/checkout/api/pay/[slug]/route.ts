import { NextResponse } from 'next/server'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CheckoutLink } from '../../../data/entities'
import { checkoutPublicSlugSchema } from '../../../data/validators'
import { CHECKOUT_ENTITY_IDS } from '../../../lib/constants'
import { resolveCheckoutPublicCustomFields } from '../../../lib/customFields'
import { resolveTenantLegalEntityName } from '../../../lib/optionalLegalServices'
import { checkoutPublicViewRateLimitConfig, enforceCheckoutRateLimit } from '../../../lib/rateLimiter'
import { handleCheckoutRouteError, readCheckoutAccessCookie, requirePreviewContext } from '../../helpers'
import {
  buildCheckoutPublicLogoUrl,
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
    const { t, translate } = await resolveTranslations()
    if (!previewRequested) {
      // Fail-open: this endpoint is read-only.
      const rateLimitResponse = await enforceCheckoutRateLimit({
        req,
        container,
        config: checkoutPublicViewRateLimitConfig,
        namespace: 'checkout-public-view',
        errorMessage: translate(
          'checkout.payPage.errors.tooManyRequests',
          'Too many checkout page requests. Please try again later.',
        ),
        posture: 'fail-open',
        resolveResource: async () => {
          const link = await loadLink()
          return link && isCheckoutLinkPublic(link.status) ? link : null
        },
      })
      if (rateLimitResponse) return rateLimitResponse
    }
    const em = container.resolve('em')
    const link = await loadLink()
    if (!link || link.checkoutType === 'simple_checkout' || (!previewRequested && !isCheckoutLinkPublic(link.status))) {
      return NextResponse.json({ error: t('checkout.errors.links.notFound', 'Payment link not found') }, { status: 404 })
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
    const legalEntity = await resolveTenantLegalEntityName(container, link.tenantId)
    return NextResponse.json({
      ...serializePublicPayLink(link),
      logoPreviewUrl: link.logoAttachmentId
        ? buildCheckoutPublicLogoUrl(link.slug, { preview: previewRequested })
        : link.logoUrl ?? null,
      publicCustomFields,
      legalEntity,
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
