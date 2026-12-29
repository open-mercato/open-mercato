import { defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { DEFAULT_WEBHOOK_BODY_LIMIT_BYTES, resolveWebhookBodyLimitBytes } from '@open-mercato/shared/lib/webhooks'
import {
  registerGatewayAdapter,
  registerPaymentGatewayDescriptor,
  registerWebhookHandler,
} from '@open-mercato/shared/modules/payment_gateways/types'
import {
  integrationCredentialsValidatorKey,
  type EffectiveCredentialsValidator,
} from '@open-mercato/core/modules/integrations/lib/credentials-field-validation'
import { stripeHealthCheck } from './lib/health'
import { stripeAdapterV20250224Acacia } from './lib/adapters/v2025-02-24.acacia'
import { stripeAdapterV20241218 } from './lib/adapters/v2024-12-18'
import { stripeAdapterV20231016 } from './lib/adapters/v2023-10-16'
import { STRIPE_SUPPORTED_CURRENCIES } from './lib/shared'
import { readStripeSessionIdHint, verifyStripeWebhook } from './lib/webhook-handler'

function registerWithActivation(container: AppContainer, activate: (callback: () => void) => void) {
  activate(() => {
    registerGatewayAdapter(stripeAdapterV20250224Acacia, { version: '2025-02-24.acacia' })
  })
  activate(() => {
    registerGatewayAdapter(stripeAdapterV20241218, { version: '2024-12-18' })
  })
  activate(() => {
    registerGatewayAdapter(stripeAdapterV20231016, { version: '2023-10-16' })
  })
  activate(() => {
    registerWebhookHandler('stripe', verifyStripeWebhook, {
      queue: 'stripe-webhook',
      readSessionIdHint: readStripeSessionIdHint,
      maxBodyBytes: Math.min(resolveWebhookBodyLimitBytes(), DEFAULT_WEBHOOK_BODY_LIMIT_BYTES),
    })
  })
  activate(() => {
    registerPaymentGatewayDescriptor({
      providerKey: 'stripe',
      label: 'Stripe',
      sessionConfig: {
        fields: [
          {
            key: 'captureMethod',
            label: 'Capture method',
            type: 'select',
            required: false,
            options: [
              { value: 'automatic', label: 'Automatic capture' },
              { value: 'manual', label: 'Manual capture' },
            ],
          },
          {
            key: 'paymentTypes',
            label: 'Payment methods',
            type: 'multiselect',
            required: false,
            options: [
              { value: 'card', label: 'Credit card' },
              { value: 'apple_pay', label: 'Apple Pay' },
              { value: 'google_pay', label: 'Google Pay' },
              { value: 'link', label: 'Link' },
            ],
          },
        ],
        supportedCurrencies: [...STRIPE_SUPPORTED_CURRENCIES],
        supportedPaymentTypes: [
          { value: 'card', label: 'Card' },
          { value: 'apple_pay', label: 'Apple Pay' },
          { value: 'google_pay', label: 'Google Pay' },
          { value: 'link', label: 'Link' },
        ],
        defaultRendererKey: 'stripe.payment_element',
        renderers: [
          {
            key: 'stripe.payment_element',
            label: 'Stripe Payment Element',
            type: 'embedded',
            description: 'Embeds Stripe Elements on the merchant page while Stripe handles payment method UX and required redirects.',
            supportedPaymentTypes: ['card', 'apple_pay', 'google_pay', 'link'],
            settingsFields: [
              {
                key: 'layout',
                label: 'Layout',
                type: 'select',
                required: false,
                options: [
                  { value: 'tabs', label: 'Tabs' },
                  { value: 'accordion', label: 'Accordion' },
                ],
              },
              {
                key: 'paymentMethodOrder',
                label: 'Payment method order',
                type: 'multiselect',
                required: false,
                options: [
                  { value: 'card', label: 'Card' },
                  { value: 'apple_pay', label: 'Apple Pay' },
                  { value: 'google_pay', label: 'Google Pay' },
                  { value: 'link', label: 'Link' },
                ],
              },
              {
                key: 'billingDetails',
                label: 'Billing details collection',
                type: 'select',
                required: false,
                options: [
                  { value: 'auto', label: 'Auto' },
                  { value: 'if_required', label: 'If required' },
                  { value: 'never', label: 'Never' },
                ],
              },
            ],
          },
        ],
        presentation: 'either',
        embeddedRenderers: ['stripe.payment_element'],
      },
    })
  })

  container.register({
    stripeHealthCheck: asValue(stripeHealthCheck),
    [integrationCredentialsValidatorKey('gateway_stripe')]: asValue<EffectiveCredentialsValidator>((credentials) => {
      if (Object.keys(credentials).length === 0) return { credentials: {} }
      const publishableKey = typeof credentials.publishableKey === 'string' ? credentials.publishableKey.trim() : ''
      const secretKey = typeof credentials.secretKey === 'string' ? credentials.secretKey.trim() : ''
      const webhookSecret = typeof credentials.webhookSecret === 'string' ? credentials.webhookSecret.trim() : ''
      if (!publishableKey || !secretKey || !webhookSecret) {
        return { errorKey: 'gateway_stripe.credentials.errors.requiredFields' }
      }
      return {
        credentials: {
          ...credentials,
          publishableKey,
          secretKey,
          webhookSecret,
        },
      }
    }),
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate) => registerProcessActivation(container, activate))
}, { legacy: register })
