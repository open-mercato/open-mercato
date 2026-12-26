import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { UnifiedPaymentStatus } from '@open-mercato/shared/modules/payment_gateways/types'
import type { CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { reportAutopayError } from '../../lib/error-reporting'
import {
  isWellFormedOrderId,
  readReturnTargets,
  resolveReturnOutcome,
  type ReturnPageKind,
} from '../../lib/launch'
import {
  acquireUntrustedPublicAdmission,
  findAutopayCandidates,
  limitPublicRequest,
  limitUnverifiedPublicRequest,
  limitVerifiedPublicRequest,
  messageResponse,
  readTransactionMetadata,
  redirectResponse,
  rewardUntrustedPublicAdmission,
} from '../../lib/public-route'
import { isValidReturnSignature, readReturnQuery } from '../../lib/return-bridge'

const INTEGRATION_ID = 'gateway_autopay'
const KEY_OUTAGE_RETRY_AFTER_SECONDS = '30'
const CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE = 'CREDENTIALS_ENCRYPTION_UNAVAILABLE'

function isCredentialsEncryptionUnavailable(error: unknown): error is Error & { reason?: string } {
  return error instanceof Error
    && (error as Error & { code?: unknown }).code === CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE
}

const MAX_REPORTED_CREDENTIALS_ERRORS = 1000
const reportedCredentialsErrors = new Set<string>()

function reportUnreadableCredentialsOnce(error: Error & { reason?: string }, tenantId: string): void {
  const reportKey = `${tenantId}:${error.reason ?? ''}`
  if (reportedCredentialsErrors.has(reportKey)) return
  if (reportedCredentialsErrors.size >= MAX_REPORTED_CREDENTIALS_ERRORS) reportedCredentialsErrors.clear()
  reportedCredentialsErrors.add(reportKey)
  reportAutopayError(error, 'gateway_autopay.return_credentials_unavailable', {
    tenantId,
    ...(error.reason ? { reason: error.reason } : {}),
  })
}

type Translate = (key: string, fallback: string) => string

function returnPageCopy(kind: ReturnPageKind, t: Translate): { title: string; message: string } {
  switch (kind) {
    case 'pending':
      return {
        title: t('gateway_autopay.return.pendingTitle', 'Payment in progress'),
        message: t(
          'gateway_autopay.return.pending',
          'Your payment is still being processed. The shop will update the order as soon as Autopay confirms it; you can close this window.',
        ),
      }
    case 'unconfirmed':
      return {
        title: t('gateway_autopay.return.unconfirmedTitle', 'Payment not confirmed yet'),
        message: t(
          'gateway_autopay.return.unconfirmed',
          'We could not confirm the result of this payment yet. Check the payment status in the shop before treating it as paid.',
        ),
      }
    case 'not_completed':
      return {
        title: t('gateway_autopay.return.notCompletedTitle', 'Payment not completed'),
        message: t(
          'gateway_autopay.return.notCompleted',
          'The payment was not completed. You can go back to the shop and try again.',
        ),
      }
    case 'settled':
      return {
        title: t('gateway_autopay.return.doneTitle', 'Payment status updated'),
        message: t('gateway_autopay.return.done', 'You can close this window and return to the shop.'),
      }
  }
}

export const metadata = {
  path: '/gateway_autopay/return',
  GET: { requireAuth: false },
}

export async function GET(req: Request) {
  const { t } = await resolveTranslations()
  const unavailable = (status: number) => messageResponse(
    {
      title: t('gateway_autopay.return.unavailableTitle', 'Payment return not recognized'),
      message: t(
        'gateway_autopay.return.unavailable',
        'We could not match this return to a payment. Go back to the shop to check the payment status.',
      ),
    },
    status,
  )

  const temporarilyUnavailable = () => {
    const response = messageResponse(
      {
        title: t('gateway_autopay.return.temporarilyUnavailableTitle', 'Payment status temporarily unavailable'),
        message: t(
          'gateway_autopay.return.temporarilyUnavailable',
          'We cannot check this payment right now. Try again shortly, or check the payment status in the shop.',
        ),
      },
      503,
    )
    response.headers.set('Retry-After', KEY_OUTAGE_RETRY_AFTER_SECONDS)
    return response
  }

  const container = await createRequestContainer()
  const limited = await limitPublicRequest(container, req, 'return')
  if (limited) return limited

  const query = readReturnQuery(new URL(req.url).searchParams)
  if (!query || !isWellFormedOrderId(query.orderId)) {
    const unverifiedLimited = await limitUnverifiedPublicRequest(container, req, 'return')
    if (unverifiedLimited) return unverifiedLimited
    return unavailable(400)
  }

  const fingerprintParts = [query.serviceId, query.orderId, query.hash]
  const admission = await acquireUntrustedPublicAdmission(container, req, 'return', fingerprintParts)
  if (!admission.allowed) return admission.response

  try {
    let transaction
    try {
      const em = container.resolve('em') as EntityManager
      const credentialsService = container.resolve('integrationCredentialsService') as CredentialsService
      const candidates = await findAutopayCandidates(em, query.orderId)

      const verified = []
      let skippedForMissingKey = false
      for (const candidate of candidates) {
        let credentials: Record<string, unknown> | null
        try {
          credentials = await credentialsService.resolve(INTEGRATION_ID, {
            organizationId: candidate.organizationId,
            tenantId: candidate.tenantId,
          })
        } catch (error: unknown) {
          if (!isCredentialsEncryptionUnavailable(error)) throw error
          reportUnreadableCredentialsOnce(error, candidate.tenantId)
          if (error.reason === 'no-dek') skippedForMissingKey = true
          continue
        }
        if (credentials && isValidReturnSignature(credentials, query)) verified.push(candidate)
      }
      if (verified.length === 0 && skippedForMissingKey) return temporarilyUnavailable()
      if (verified.length !== 1) {
        const unverifiedLimited = await limitUnverifiedPublicRequest(container, req, 'return', fingerprintParts)
        if (unverifiedLimited) return unverifiedLimited
        return unavailable(400)
      }
      ;[transaction] = verified
    } finally {
      admission.release()
    }

    await rewardUntrustedPublicAdmission(container, 'return', admission)
    const verifiedLimited = await limitVerifiedPublicRequest(container, req, 'return', transaction)
    if (verifiedLimited) return verifiedLimited
    let status = transaction.unifiedStatus as UnifiedPaymentStatus
    try {
      const service = container.resolve('paymentGatewayService') as PaymentGatewayService
      const canonical = await service.getPaymentStatus(transaction.id, {
        organizationId: transaction.organizationId,
        tenantId: transaction.tenantId,
      })
      status = canonical.status
    } catch (error) {
      reportAutopayError(error, 'gateway_autopay.return_failed')
    }

    const outcome = resolveReturnOutcome(status, readReturnTargets(readTransactionMetadata(transaction).returnTargets))
    if (outcome.kind === 'redirect') return redirectResponse(outcome.url)
    return messageResponse(
      returnPageCopy(outcome.kind, t),
      200,
      outcome.shopUrl ? { href: outcome.shopUrl, label: t('gateway_autopay.return.backToShop', 'Back to the shop') } : null,
    )
  } catch (error) {
    reportAutopayError(error, 'gateway_autopay.return_failed')
    if (isEncryptionUnavailableError(error)) return temporarilyUnavailable()
    return unavailable(500)
  }
}

export const openApi = {
  tags: ['Autopay'],
  summary: 'Autopay payer return',
  methods: {
    GET: {
      summary: 'Verify the signed return from Autopay, refresh the payment status and send the payer back to the shop',
      tags: ['Autopay'],
      responses: [
        {
          status: 200,
          description: 'Status refreshed; the payer sees a status page instead of a redirect: payment still in progress or settled with no shop address stored, not completed with no cancel address stored, or a status the gateway could not confirm (with a link back to the shop)',
        },
        {
          status: 302,
          description: 'Redirect to the shop success page (paid, or still pending: the shop reads the final status through the API) or cancel page (failed, cancelled, expired)',
        },
        { status: 400, description: 'The return could not be matched to exactly one payment' },
        { status: 429, description: 'Too many requests' },
        { status: 500, description: 'The return could not be processed' },
        { status: 503, description: 'Gateway credentials temporarily unavailable; retry after the Retry-After delay' },
      ],
    },
  },
}

export default GET
