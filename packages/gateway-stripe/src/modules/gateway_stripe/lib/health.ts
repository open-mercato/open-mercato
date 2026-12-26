import Stripe from 'stripe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export interface HealthCheckResult {
  status: 'healthy' | 'unhealthy'
  message: string
  details: Record<string, unknown>
  checkedAt: Date
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export const stripeHealthCheck = {
  async check(credentials: Record<string, unknown>): Promise<HealthCheckResult> {
    try {
      const secretKey = readNonEmptyString(credentials?.secretKey)
      if (!secretKey) {
        const { translate } = await resolveTranslations()
        return {
          status: 'unhealthy',
          message: translate('gateway_stripe.health.secretKeyMissing', 'Stripe secret key is not configured.'),
          details: { error: 'Missing Stripe secret key', missingCredential: 'secretKey' },
          checkedAt: new Date(),
        }
      }

      const webhookSecret = readNonEmptyString(credentials?.webhookSecret)
      if (!webhookSecret) {
        const { translate } = await resolveTranslations()
        return {
          status: 'unhealthy',
          message: translate('gateway_stripe.health.webhookSecretMissing', 'Stripe webhook signing secret is not configured.'),
          details: { error: 'Missing Stripe webhook signing secret', missingCredential: 'webhookSecret' },
          checkedAt: new Date(),
        }
      }

      const stripe = new Stripe(secretKey)
      const account = await stripe.accounts.retrieveCurrent()

      return {
        status: 'healthy',
        message: `Connected to Stripe account ${account.id}`,
        details: {
          accountId: account.id,
          businessType: account.business_type,
          chargesEnabled: account.charges_enabled,
          payoutsEnabled: account.payouts_enabled,
          country: account.country,
        },
        checkedAt: new Date(),
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Unknown error'
      return {
        status: 'unhealthy',
        message: `Stripe connection failed: ${message}`,
        details: { error: message },
        checkedAt: new Date(),
      }
    }
  },
}
