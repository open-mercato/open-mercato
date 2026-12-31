/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import {
  ACTION_LOG_REDACTORS_DI_KEY,
  omitSalesProviderSecrets,
  redactActionLogEntries,
} from '@open-mercato/core/modules/audit_logs/lib/actionLogRedaction'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { searchConfig } from '../../search'
import { registerDefaultSalesProviders } from '../providers/defaultProviders'
import {
  getPaymentProvider,
  registerPaymentProvider,
  registerShippingProvider,
} from '../providers/registry'
import {
  buildPaymentMethodSnapshotFromEntity,
  buildShippingMethodSnapshotFromEntity,
  mergeSanitizedProviderSettings,
  readSanitizedProviderSettings,
  salesProviderSecretActionLogRedactor,
  sanitizeMethodMetadata,
  sanitizeMethodSnapshot,
  sanitizeProviderAdjustmentMetadata,
  sanitizeProviderSettings,
} from '../providers/sanitization'
import { DefaultSalesCalculationService } from '../../services/salesCalculationService'
import { ensureProviderTotalsCalculator } from '../providers/totals'

const FAKE_SECRET_KEY = 'sk_test_fake_placeholder_secret_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_placeholder_webhook_13924'
const FAKE_SHIPPING_TOKEN = 'ship_tok_fake_placeholder_13924'
const FAKE_CUSTOM_VAULT_PIN = 'vault_pin_fake_placeholder_13924'

describe('sales provider secret sanitization (#13924)', () => {
  beforeAll(() => {
    registerDefaultSalesProviders()
    registerPaymentProvider({
      key: 'test-custom-vault-pay',
      label: 'Custom Vault Pay',
      settings: {
        schema: z.object({
          merchantVaultPin: z.string().optional(),
          feeFlat: z.number().optional(),
        }),
        fields: [
          { key: 'merchantVaultPin', label: 'Merchant Vault PIN', type: 'secret' },
          { key: 'feeFlat', label: 'Flat Fee', type: 'number' },
        ],
      },
      async calculate(input) {
        const feeFlat = Number(input.settings?.feeFlat ?? 0)
        return {
          adjustments: [
            {
              scope: 'order',
              kind: 'surcharge',
              code: 'custom-vault-fee',
              label: 'Custom Vault Fee',
              calculatorKey: 'payment-provider:test-custom-vault-pay',
              amountNet: feeFlat,
              amountGross: feeFlat,
              currencyCode: input.context.currencyCode,
              metadata: {
                merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
                secretKey: FAKE_SECRET_KEY,
                feeFlat,
              },
            },
          ],
          metadata: {
            merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
            provider: 'test-custom-vault-pay',
          },
        }
      },
    })
    registerShippingProvider({
      key: 'test-custom-carrier',
      label: 'Custom Carrier',
      settings: {
        schema: z.object({
          carrierPasscode: z.string().optional(),
          handlingFee: z.number().optional(),
        }),
        fields: [
          { key: 'carrierPasscode', label: 'Carrier Passcode', type: 'secret' },
          { key: 'handlingFee', label: 'Handling Fee', type: 'number' },
        ],
      },
      async calculate(input) {
        const handlingFee = Number(input.settings?.handlingFee ?? 0)
        return {
          adjustments: [
            {
              scope: 'order',
              kind: 'shipping',
              code: 'custom-carrier',
              label: 'Custom Carrier',
              calculatorKey: 'shipping-provider:test-custom-carrier',
              amountNet: handlingFee,
              amountGross: handlingFee,
              currencyCode: input.context.currencyCode,
              metadata: {
                carrierPasscode: 'carrier_pass_fake_13924',
                handlingFee,
              },
            },
          ],
          metadata: {
            carrierPasscode: 'carrier_pass_fake_13924',
            service: 'standard',
          },
        }
      },
    })
  })

  it('removes secretKey and webhookSecret from the built-in Stripe provider schema and fields', () => {
    const stripe = getPaymentProvider('stripe')
    expect(stripe).toBeDefined()
    const fieldKeys = (stripe?.settings?.fields ?? []).map((field) => field.key)
    expect(fieldKeys).not.toContain('secretKey')
    expect(fieldKeys).not.toContain('webhookSecret')
    expect(fieldKeys).toContain('publishableKey')
    const publishableField = stripe?.settings?.fields.find((field) => field.key === 'publishableKey')
    expect(publishableField?.type).toBe('text')
    expect(publishableField?.required).not.toBe(true)
  })

  it('preserves Stripe fee calculation parity and never emits secrets into adjustment metadata', async () => {
    const stripe = getPaymentProvider('stripe')!
    const result = await stripe.calculate!({
      method: { code: 'stripe', name: 'Stripe' },
      settings: {
        secretKey: FAKE_SECRET_KEY,
        webhookSecret: FAKE_WEBHOOK_SECRET,
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
        captureMethod: 'automatic',
      },
      document: {
        totals: { grandTotalGrossAmount: 100, grandTotalGrossAmountExact: '100' },
      } as never,
      lines: [],
      context: { tenantId: 't1', organizationId: 'o1', currencyCode: 'USD', amountDecimalPlaces: 2 },
    })

    expect(result?.adjustments).toHaveLength(1)
    expect(result?.adjustments[0]?.amountNetExact).toBe('3.2')
    expect(result?.adjustments[0]?.amountGrossExact).toBe('3.2')
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(FAKE_SECRET_KEY)
    expect(serialized).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(serialized).not.toContain('secretKey')
    expect(serialized).not.toContain('webhookSecret')
    expect(result?.adjustments[0]?.metadata).toEqual({
      applicationFeeFlat: '0.3',
      applicationFeePercent: 2.9,
      captureMethod: 'automatic',
    })
  })

  it('strips heuristic and provider-declared secret keys from providerSettings while retaining non-secret settings', () => {
    const cleaned = sanitizeProviderSettings('payment', 'stripe', {
      secretKey: FAKE_SECRET_KEY,
      webhookSecret: FAKE_WEBHOOK_SECRET,
      api_key: 'fake_api_key',
      clientSecret: 'fake_client_secret',
      accessToken: 'fake_access_token',
      nested: {
        signingSecret: 'fake_nested_secret',
        region: 'eu-west-1',
      },
      onlySecretsNested: {
        password: 'fake_password',
      },
      publishableKey: 'pk_test_fake_13924',
      applicationFeePercent: 2.9,
      applicationFeeFlat: '0.30',
      captureMethod: 'automatic',
    })

    expect(cleaned).toEqual({
      nested: { region: 'eu-west-1' },
      publishableKey: 'pk_test_fake_13924',
      applicationFeePercent: 2.9,
      applicationFeeFlat: '0.30',
      captureMethod: 'automatic',
    })

    const customCleaned = sanitizeProviderSettings('payment', 'test-custom-vault-pay', {
      merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
      feeFlat: 4.5,
    })
    expect(customCleaned).toEqual({ feeFlat: 4.5 })
  })

  it('clears stale metadata.providerSettings when providerSettings is explicitly cleared', () => {
    const existingMeta = {
      providerSettings: {
        secretKey: FAKE_SECRET_KEY,
        applicationFeePercent: 2.9,
      },
      displayBadge: 'Card',
    }

    const cleared = mergeSanitizedProviderSettings('payment', 'stripe', existingMeta, {})
    expect(cleared).toEqual({ displayBadge: 'Card' })
    expect(readSanitizedProviderSettings('payment', 'stripe', cleared)).toBeNull()

    const updated = mergeSanitizedProviderSettings('payment', 'stripe', existingMeta, {
      secretKey: FAKE_SECRET_KEY,
      applicationFeePercent: 1.5,
    })
    expect(updated).toEqual({
      displayBadge: 'Card',
      providerSettings: { applicationFeePercent: 1.5 },
    })

    // When settings is omitted (`undefined`), sanitized metadata.providerSettings is preserved
    const preserved = mergeSanitizedProviderSettings('payment', 'stripe', existingMeta, undefined)
    expect(preserved).toEqual({
      displayBadge: 'Card',
      providerSettings: { applicationFeePercent: 2.9 },
    })
  })

  it('builds allowlisted payment and shipping method snapshots without copying raw metadata', () => {
    const paymentSnapshot = buildPaymentMethodSnapshotFromEntity({
      id: 'pm-1',
      code: 'stripe',
      name: 'Stripe',
      providerKey: 'stripe',
      terms: 'Net 0',
      metadata: {
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          applicationFeePercent: 2.9,
          applicationFeeFlat: '0.30',
        },
        internalSecretNote: 'do_not_copy_metadata',
      },
    })

    expect(paymentSnapshot).toEqual({
      id: 'pm-1',
      code: 'stripe',
      name: 'Stripe',
      description: null,
      providerKey: 'stripe',
      terms: 'Net 0',
      providerSettings: {
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
    })
    expect('metadata' in paymentSnapshot).toBe(false)

    const shippingSnapshot = buildShippingMethodSnapshotFromEntity({
      id: 'sm-1',
      code: 'flat',
      name: 'Flat Rate',
      carrierCode: 'ups',
      providerKey: 'flat-rate',
      serviceLevel: 'ground',
      estimatedTransitDays: 3,
      baseRateNet: '10.00',
      baseRateGross: '12.30',
      currencyCode: 'USD',
      metadata: {
        providerSettings: {
          apiToken: FAKE_SHIPPING_TOKEN,
          applyBaseRate: true,
          rates: [{ metric: 'subtotal', min: 0, amountNet: 10, amountGross: 12.3 }],
        },
        rawCarrierSecret: 'should_not_exist',
      },
    })

    expect(shippingSnapshot).toEqual({
      id: 'sm-1',
      code: 'flat',
      name: 'Flat Rate',
      description: null,
      carrierCode: 'ups',
      providerKey: 'flat-rate',
      serviceLevel: 'ground',
      estimatedTransitDays: 3,
      baseRateNet: '10.00',
      baseRateGross: '12.30',
      currencyCode: 'USD',
      providerSettings: {
        applyBaseRate: true,
        rates: [{ metric: 'subtotal', min: 0, amountNet: 10, amountGross: 12.3 }],
      },
    })
    expect('metadata' in shippingSnapshot).toBe(false)
  })

  it('rescues non-secret metadata.providerSettings on legacy snapshots while dropping metadata and secrets', () => {
    const legacySnapshot = {
      id: 'pm-legacy',
      code: 'stripe',
      name: 'Stripe Legacy',
      providerKey: 'stripe',
      terms: null,
      metadata: {
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          applicationFeePercent: 2.9,
          applicationFeeFlat: '0.30',
        },
        otherLegacyMeta: 'dropped',
      },
    }

    const sanitized = sanitizeMethodSnapshot('payment', legacySnapshot)
    expect(sanitized).toEqual({
      id: 'pm-legacy',
      code: 'stripe',
      name: 'Stripe Legacy',
      providerKey: 'stripe',
      terms: null,
      providerSettings: {
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
    })
    expect(JSON.stringify(sanitized)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(sanitized)).not.toContain('metadata')

    // Preserves non-secret custom fields without injecting empty providerSettings
    expect(sanitizeMethodSnapshot('shipping', { note: 'carrier retry' })).toEqual({
      note: 'carrier retry',
    })
  })

  it('strips secrets during sales provider totals calculation while preserving exact totals', async () => {
    ensureProviderTotalsCalculator()
    const calculationService = new DefaultSalesCalculationService(null)

    const result = await calculationService.calculateDocumentTotals({
      documentKind: 'order',
      lines: [
        {
          id: 'line-1',
          lineNumber: 1,
          kind: 'product',
          quantity: 1,
          currencyCode: 'USD',
          unitPriceNet: 100,
          unitPriceGross: 100,
          discountAmount: 0,
          discountPercent: 0,
          taxRate: 0,
          taxAmount: 0,
        },
      ],
      adjustments: [],
      context: {
        tenantId: 't1',
        organizationId: 'o1',
        currencyCode: 'USD',
        metadata: {
          paymentMethod: {
            code: 'custom-vault',
            name: 'Custom Vault',
            providerKey: 'test-custom-vault-pay',
            metadata: {
              providerSettings: {
                merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
                secretKey: FAKE_SECRET_KEY,
                feeFlat: 4.5,
              },
            },
          },
          shippingMethod: {
            code: 'custom-ship',
            name: 'Custom Ship',
            providerKey: 'test-custom-carrier',
            providerSettings: {
              carrierPasscode: 'carrier_pass_fake_13924',
              handlingFee: 7.25,
            },
          },
        },
      },
    })

    const payAdj = result.adjustments.find((a) => a.calculatorKey === 'payment-provider:test-custom-vault-pay')
    const shipAdj = result.adjustments.find((a) => a.calculatorKey === 'shipping-provider:test-custom-carrier')
    expect(payAdj?.amountGross).toBe(4.5)
    expect(shipAdj?.amountGross).toBe(7.25)
    expect(result.totals.grandTotalGrossAmount).toBe(111.75)
    expect(JSON.stringify(result)).not.toContain(FAKE_CUSTOM_VAULT_PIN)
    expect(JSON.stringify(result)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(result)).not.toContain('carrier_pass_fake_13924')
    expect(payAdj?.metadata).toEqual({ feeFlat: 4.5 })
    expect(shipAdj?.metadata).toEqual({ handlingFee: 7.25 })
    expect(result.metadata?.['payment-provider:test-custom-vault-pay']).toEqual({
      provider: 'test-custom-vault-pay',
    })
    expect(result.metadata?.['shipping-provider:test-custom-carrier']).toEqual({
      service: 'standard',
    })
  })

  it('leaves non-provider adjustment metadata intact while stripping provider adjustment secrets', () => {
    expect(
      sanitizeProviderAdjustmentMetadata('payment-provider:stripe', {
        secretKey: FAKE_SECRET_KEY,
        applicationFeePercent: 2.9,
      }),
    ).toEqual({ applicationFeePercent: 2.9 })

    expect(
      sanitizeProviderAdjustmentMetadata('custom-discount', {
        couponToken: 'SUMMER25',
      }),
    ).toEqual({ couponToken: 'SUMMER25' })

    expect(sanitizeMethodMetadata('payment', 'stripe', { providerSettings: { secretKey: FAKE_SECRET_KEY } })).toBeNull()
  })

  it('redacts sales provider secrets in audit_logs via built-in fallback and DI redactor without mutating inputs', async () => {
    const methodLog = {
      id: 'log-method-1',
      resourceKind: 'sales.payment-method',
      resourceId: 'pm-1',
      snapshotBefore: {
        id: 'pm-1',
        providerKey: 'test-custom-vault-pay',
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
          feeFlat: 4.5,
        },
        metadata: {
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
            feeFlat: 4.5,
          },
        },
      },
      snapshotAfter: {
        id: 'pm-1',
        providerKey: 'stripe',
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          webhookSecret: FAKE_WEBHOOK_SECRET,
          applicationFeePercent: 2.9,
        },
      },
      changesJson: {
        providerKey: {
          from: 'test-custom-vault-pay',
          to: 'stripe',
        },
        providerSettings: {
          from: {
            secretKey: FAKE_SECRET_KEY,
            merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
            applicationFeePercent: 2.5,
          },
          to: { secretKey: 'sk_test_fake_new', applicationFeePercent: 2.9 },
        },
        'metadata.providerSettings': {
          from: {
            secretKey: FAKE_SECRET_KEY,
            merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
            applicationFeePercent: 2.5,
          },
          to: { secretKey: 'sk_test_fake_new', applicationFeePercent: 2.9 },
        },
        'metadata.providerSettings.webhookSecret': {
          from: FAKE_WEBHOOK_SECRET,
          to: 'whsec_fake_new',
        },
      },
      commandPayload: {
        undo: {
          before: {
            providerKey: 'test-custom-vault-pay',
            providerSettings: {
              secretKey: FAKE_SECRET_KEY,
              merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
              feeFlat: 4.5,
            },
          },
          after: {
            providerKey: 'stripe',
            providerSettings: {
              secretKey: FAKE_SECRET_KEY,
              applicationFeePercent: 2.9,
            },
          },
        },
        __redoInput: {
          providerKey: 'stripe',
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            merchantVaultPin: FAKE_CUSTOM_VAULT_PIN,
            applicationFeePercent: 2.9,
          },
        },
      },
    } as unknown as ActionLog

    const orderLog = {
      id: 'log-order-1',
      resourceKind: 'sales.order',
      resourceId: 'ord-1',
      snapshotBefore: null,
      snapshotAfter: {
        order: {
          id: 'ord-1',
          paymentMethodSnapshot: {
            id: 'pm-1',
            providerKey: 'stripe',
            metadata: {
              providerSettings: {
                secretKey: FAKE_SECRET_KEY,
                applicationFeePercent: 2.9,
              },
            },
          },
          shippingMethodSnapshot: {
            id: 'sm-1',
            providerKey: 'flat-rate',
            providerSettings: {
              apiToken: FAKE_SHIPPING_TOKEN,
              applyBaseRate: true,
            },
          },
        },
        adjustments: [
          {
            calculatorKey: 'payment-provider:stripe',
            metadata: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 },
          },
        ],
      },
      changesJson: {
        'order.paymentMethodSnapshot': {
          from: null,
          to: {
            id: 'pm-1',
            providerKey: 'stripe',
            metadata: { providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 } },
          },
        },
        'order.paymentMethodSnapshot.metadata.providerSettings.secretKey': {
          from: null,
          to: FAKE_SECRET_KEY,
        },
      },
    } as unknown as ActionLog

    // Built-in zero-cross-module fallback works even when sales module / DI redactor is absent.
    const emptyContainer = createContainer()
    const fallbackRedacted = await redactActionLogEntries(
      emptyContainer,
      {} as EntityManager,
      { tenantId: 't1', organizationId: 'o1' },
      'user-1',
      [methodLog, orderLog],
    )
    expect(JSON.stringify(fallbackRedacted)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(fallbackRedacted)).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(JSON.stringify(fallbackRedacted)).not.toContain(FAKE_SHIPPING_TOKEN)
    expect((fallbackRedacted[0].snapshotAfter as Record<string, unknown>).providerSettings).toEqual({
      applicationFeePercent: 2.9,
    })
    expect((fallbackRedacted[1].snapshotAfter as { order: Record<string, unknown> }).order.paymentMethodSnapshot).toEqual({
      id: 'pm-1',
      providerKey: 'stripe',
      providerSettings: { applicationFeePercent: 2.9 },
    })

    // With DI redactor registered, custom provider-declared type:'secret' fields (merchantVaultPin) are stripped too.
    const fullContainer = createContainer()
    fullContainer.register({
      [ACTION_LOG_REDACTORS_DI_KEY]: asValue([salesProviderSecretActionLogRedactor]),
    })
    const diRedacted = await redactActionLogEntries(
      fullContainer,
      {} as EntityManager,
      { tenantId: 't1', organizationId: 'o1' },
      'user-1',
      [methodLog, orderLog],
    )
    expect(JSON.stringify(diRedacted)).not.toContain(FAKE_CUSTOM_VAULT_PIN)
    expect(JSON.stringify(diRedacted)).not.toContain(FAKE_SECRET_KEY)
    expect((diRedacted[0].snapshotBefore as Record<string, unknown>).providerSettings).toEqual({
      feeFlat: 4.5,
    })
    expect((diRedacted[0].changesJson as Record<string, unknown>).providerKey).toEqual({
      from: 'test-custom-vault-pay',
      to: 'stripe',
    })
    expect((diRedacted[0].changesJson as Record<string, unknown>)['metadata.providerSettings']).toEqual({
      from: { applicationFeePercent: 2.5 },
      to: { applicationFeePercent: 2.9 },
    })

    // Direct helper does not mutate original entry and redacts commandPayload.undo.before/after
    const direct = omitSalesProviderSecrets('sales.payment-method', methodLog)
    expect(JSON.stringify(direct)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(direct)).not.toContain(FAKE_WEBHOOK_SECRET)
    expect((direct.changesJson as Record<string, unknown>).providerKey).toEqual({
      from: 'test-custom-vault-pay',
      to: 'stripe',
    })
    expect((direct.changesJson as Record<string, unknown>)['metadata.providerSettings']).toEqual({
      from: { merchantVaultPin: FAKE_CUSTOM_VAULT_PIN, applicationFeePercent: 2.5 },
      to: { applicationFeePercent: 2.9 },
    })
    expect(JSON.stringify(methodLog)).toContain(FAKE_SECRET_KEY)

    // Snake-case legacy audit payloads are redacted too
    const snakeOrderLog = {
      id: 'log-order-snake',
      resourceKind: 'sales.order',
      resourceId: 'ord-snake',
      snapshotBefore: null,
      snapshotAfter: {
        order: {
          payment_method_snapshot: {
            id: 'pm-1',
            providerKey: 'stripe',
            metadata: { providerSettings: { secretKey: FAKE_SECRET_KEY, applicationFeePercent: 2.9 } },
          },
        },
      },
      changesJson: {
        'order.payment_method_snapshot': {
          from: null,
          to: { id: 'pm-1', metadata: { providerSettings: { secretKey: FAKE_SECRET_KEY } } },
        },
      },
    } as unknown as ActionLog
    const snakeRedacted = omitSalesProviderSecrets('sales.order', snakeOrderLog)
    expect(JSON.stringify(snakeRedacted)).not.toContain(FAKE_SECRET_KEY)
  })

  it('excludes payment/shipping snapshots and method/adjustment metadata from sales search indexing', () => {
    const byId = new Map(searchConfig.entities.map((entry) => [entry.entityId, entry]))
    for (const docId of ['sales:sales_order', 'sales:sales_quote']) {
      const excluded = byId.get(docId)?.fieldPolicy?.excluded ?? []
      expect(excluded).toEqual(
        expect.arrayContaining([
          'payment_method_snapshot',
          'paymentMethodSnapshot',
          'shipping_method_snapshot',
          'shippingMethodSnapshot',
        ]),
      )
    }
    for (const metaId of [
      'sales:sales_payment_method',
      'sales:sales_shipping_method',
      'sales:sales_order_adjustment',
      'sales:sales_quote_adjustment',
    ]) {
      const excluded = byId.get(metaId)?.fieldPolicy?.excluded ?? []
      expect(excluded).toContain('metadata')
    }
  })
})
