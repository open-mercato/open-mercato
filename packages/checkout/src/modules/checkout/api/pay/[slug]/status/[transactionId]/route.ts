import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { CheckoutLink, CheckoutTransaction } from '../../../../../data/entities'
import { checkoutPublicSlugSchema } from '../../../../../data/validators'
import { checkoutStatusRateLimitConfig, enforceCheckoutRateLimit } from '../../../../../lib/rateLimiter'
import { handleCheckoutRouteError, requireCheckoutPasswordSession } from '../../../../helpers'
import { checkoutTag } from '../../../../openapi'

const transactionIdSchema = z.string().uuid()

export const metadata = {
  path: '/checkout/pay/[slug]/status/[transactionId]',
  GET: { requireAuth: false },
}

export async function GET(req: Request, { params }: { params: Promise<{ slug: string; transactionId: string }> | { slug: string; transactionId: string } }) {
  try {
    const resolvedParams = await params
    const parsedSlug = checkoutPublicSlugSchema.safeParse(resolvedParams.slug)
    const container = await createRequestContainer()
<<<<<<< HEAD
=======
    let linkLookup: Promise<CheckoutLink | null> | undefined
    const loadLink = () => linkLookup ??= parsedSlug.success
      ? findOneWithDecryption(container.resolve('em'), CheckoutLink, {
        slug: parsedSlug.data,
        deletedAt: null,
      })
      : Promise.resolve(null)
>>>>>>> ca6fb5ea83 (fix(forms, checkout, attachments, sso): reject malformed anonymous input and redact forms runtime errors (#13973) (#14575))
    // Fail-open: this endpoint is read-only.
    const rateLimitResponse = await enforceCheckoutRateLimit({
      req,
      container,
      config: checkoutStatusRateLimitConfig,
      namespace: 'checkout-status',
      errorMessage: 'Too many checkout status requests. Please try again later.',
      posture: 'fail-open',
    })
    if (rateLimitResponse) return rateLimitResponse
    const em = container.resolve('em')
    const paymentGatewayService = container.resolve('paymentGatewayService') as PaymentGatewayService
    const link = await findOneWithDecryption(em, CheckoutLink, {
      slug: resolvedParams.slug,
      deletedAt: null,
    })
    if (!link) {
      return NextResponse.json({ error: 'Payment link not found' }, { status: 404 })
    }
    if (link.passwordHash) {
      requireCheckoutPasswordSession(req, link.slug, {
        linkId: link.id,
        sessionVersion: link.passwordHash,
      })
    }
    const parsedTransactionId = transactionIdSchema.safeParse(resolvedParams.transactionId)
    if (!parsedTransactionId.success) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }
    let transaction = await findOneWithDecryption(em, CheckoutTransaction, {
      id: parsedTransactionId.data,
      linkId: link.id,
      organizationId: link.organizationId,
      tenantId: link.tenantId,
    }, undefined, { organizationId: link.organizationId, tenantId: link.tenantId })
    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }
    if (transaction.gatewayTransactionId && (transaction.status === 'processing' || transaction.status === 'pending')) {
      await paymentGatewayService.getPaymentStatus(transaction.gatewayTransactionId, {
        organizationId: link.organizationId,
        tenantId: link.tenantId,
      }).catch(() => null)
      transaction = await findOneWithDecryption(em, CheckoutTransaction, {
        id: parsedTransactionId.data,
        linkId: link.id,
        organizationId: link.organizationId,
        tenantId: link.tenantId,
      }, undefined, { organizationId: link.organizationId, tenantId: link.tenantId })
    }
    if (!transaction) {
      return NextResponse.json({ error: 'Transaction not found' }, { status: 404 })
    }
    return NextResponse.json({
      status: transaction.status,
      paymentStatus: transaction.paymentStatus ?? null,
      link: {
        title: link.title ?? link.name ?? null,
        successTitle: link.successTitle ?? null,
        successMessage: link.successMessage ?? null,
        cancelTitle: link.cancelTitle ?? null,
        cancelMessage: link.cancelMessage ?? null,
        errorTitle: link.errorTitle ?? null,
        errorMessage: link.errorMessage ?? null,
      },
    })
  } catch (error) {
    return handleCheckoutRouteError(error)
  }
}

export const openApi = {
  tags: [checkoutTag],
}

export default GET
