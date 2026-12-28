/** @jest-environment node */

import { asValue, createContainer, InjectionMode } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands/types'
import { z } from 'zod'
import { registerDefaultSalesProviders } from '../../lib/providers/defaultProviders'
import { registerPaymentProvider } from '../../lib/providers/registry'

jest.mock('#generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_payment_method: 'sales.sales_payment_method',
      sales_shipping_method: 'sales.sales_shipping_method',
    },
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

const TEST_TENANT_ID = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const TEST_ORG_ID = 'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
const METHOD_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const FAKE_SECRET_KEY = 'sk_test_fake_config_13924'
const FAKE_WEBHOOK_SECRET = 'whsec_fake_config_13924'
const FAKE_SHIPPING_SECRET = 'ship_secret_fake_config_13924'
const FAKE_VAULT_PIN = 'vault_pin_fake_config_13924'

type PersistedRecord = Record<string, unknown>

function buildHarness(existing: PersistedRecord | null = null) {
  const persisted: PersistedRecord[] = []
  let em: Record<string, unknown>
  em = {
    fork: () => em,
    create: (_entity: unknown, data: PersistedRecord) => ({ id: METHOD_ID, ...data }),
    persist: (entity: PersistedRecord) => {
      persisted.push(entity)
    },
    findOne: async () => existing,
    flush: async () => undefined,
  }

  const container = createContainer({ injectionMode: InjectionMode.PROXY })
  container.register({
    em: asValue(em),
    dataEngine: asValue({ setCustomFields: jest.fn(async () => undefined) }),
  })

  const ctx: CommandRuntimeContext = {
    container,
    auth: null,
    organizationScope: null,
    selectedOrganizationId: TEST_ORG_ID,
    organizationIds: [TEST_ORG_ID],
  }

  return { persisted, ctx }
}

function getHandler(commandId: string) {
  const handler = commandRegistry.get<unknown, Record<string, unknown>>(commandId)
  expect(handler).toBeTruthy()
  return handler!
}

describe('sales method configuration commands strip provider secrets (#13924)', () => {
  beforeAll(async () => {
    registerDefaultSalesProviders()
    registerPaymentProvider({
      key: 'test-config-vault',
      label: 'Test Config Vault',
      settings: {
        schema: z.object({
          vaultPin: z.string().optional(),
          feeFlat: z.number().optional(),
        }),
        fields: [
          { key: 'vaultPin', label: 'Vault PIN', type: 'secret' },
          { key: 'feeFlat', label: 'Flat Fee', type: 'number' },
        ],
      },
    })
    commandRegistry.clear?.()
    await import('../configuration')
  })

  it('strips secrets on payment method create and returns sanitized buildLog + redoInput', async () => {
    const { persisted, ctx } = buildHarness()
    const handler = getHandler('sales.payment-methods.create')
    const rawInput = {
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      name: 'Stripe Card',
      code: 'stripe_card',
      providerKey: 'stripe',
      providerSettings: {
        secretKey: FAKE_SECRET_KEY,
        webhookSecret: FAKE_WEBHOOK_SECRET,
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
      metadata: {
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
        },
        customTag: 'checkout',
      },
    }

    const result = await handler.execute(rawInput, ctx)
    expect(persisted).toHaveLength(1)
    expect(persisted[0].metadata).toEqual({
      customTag: 'checkout',
      providerSettings: {
        publishableKey: 'pk_test_fake_13924',
        applicationFeePercent: 2.9,
        applicationFeeFlat: '0.30',
      },
    })
    expect(JSON.stringify(persisted[0])).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(persisted[0])).not.toContain(FAKE_WEBHOOK_SECRET)

    const logPayload = await handler.buildLog?.({
      input: rawInput,
      result,
      ctx,
      snapshots: {
        after: {
          id: METHOD_ID,
          organizationId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          name: 'Stripe Card',
          code: 'stripe_card',
          providerKey: 'stripe',
          metadata: persisted[0].metadata,
          providerSettings: {
            publishableKey: 'pk_test_fake_13924',
            applicationFeePercent: 2.9,
            applicationFeeFlat: '0.30',
          },
        },
      },
    })
    expect(logPayload).toBeTruthy()
    expect(JSON.stringify(logPayload)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(logPayload)).not.toContain(FAKE_WEBHOOK_SECRET)
    expect(logPayload?.redoInput).toEqual(
      expect.objectContaining({
        providerKey: 'stripe',
        providerSettings: {
          publishableKey: 'pk_test_fake_13924',
          applicationFeePercent: 2.9,
          applicationFeeFlat: '0.30',
        },
      }),
    )
  })

  it('re-sanitizes existing metadata on payment method update, supports clearing providerSettings, and switches providerKey safely', async () => {
    const existing: PersistedRecord = {
      id: METHOD_ID,
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      name: 'Legacy Stripe',
      code: 'legacy_stripe',
      providerKey: 'stripe',
      metadata: {
        providerSettings: {
          secretKey: FAKE_SECRET_KEY,
          vaultPin: FAKE_VAULT_PIN,
          feeFlat: 2,
          applicationFeePercent: 2.9,
        },
        keepMe: true,
      },
      isActive: true,
    }
    const { ctx } = buildHarness(existing)
    const handler = getHandler('sales.payment-methods.update')

    // Switching providerKey without sending providerSettings re-sanitizes under the new provider
    await handler.execute(
      {
        id: METHOD_ID,
        providerKey: 'test-config-vault',
      },
      ctx,
    )
    expect(existing.metadata).toEqual({
      keepMe: true,
      providerSettings: {
        feeFlat: 2,
        applicationFeePercent: 2.9,
      },
    })
    expect(JSON.stringify(existing.metadata)).not.toContain(FAKE_SECRET_KEY)
    expect(JSON.stringify(existing.metadata)).not.toContain(FAKE_VAULT_PIN)

    // Explicit clear removes providerSettings completely
    await handler.execute(
      {
        id: METHOD_ID,
        providerSettings: {},
      },
      ctx,
    )
    expect(existing.metadata).toEqual({ keepMe: true })

    // Updating metadata.providerSettings without top-level providerSettings keeps sanitized settings
    await handler.execute(
      {
        id: METHOD_ID,
        metadata: {
          keepMe: true,
          providerSettings: {
            secretKey: FAKE_SECRET_KEY,
            feeFlat: 3.5,
          },
        },
      },
      ctx,
    )
    expect(existing.metadata).toEqual({
      keepMe: true,
      providerSettings: { feeFlat: 3.5 },
    })
  })

  it('strips secrets on shipping method create and update and keeps non-secret rate rules', async () => {
    const { persisted, ctx } = buildHarness()
    const createHandler = getHandler('sales.shipping-methods.create')
    const rawInput = {
      organizationId: TEST_ORG_ID,
      tenantId: TEST_TENANT_ID,
      name: 'Flat Rate',
      code: 'flat_rate',
      providerKey: 'flat-rate',
      providerSettings: {
        apiKey: FAKE_SHIPPING_SECRET,
        applyBaseRate: false,
        rates: [{ metric: 'subtotal', min: 0, amountNet: 12, amountGross: 12 }],
      },
    }

    const result = await createHandler.execute(rawInput, ctx)
    expect(persisted[0].metadata).toEqual({
      providerSettings: {
        applyBaseRate: false,
        rates: [{ metric: 'subtotal', min: 0, amountNet: 12, amountGross: 12 }],
      },
    })
    expect(JSON.stringify(persisted[0])).not.toContain(FAKE_SHIPPING_SECRET)

    const logPayload = await createHandler.buildLog?.({
      input: rawInput,
      result,
      ctx,
      snapshots: {
        after: {
          id: METHOD_ID,
          organizationId: TEST_ORG_ID,
          tenantId: TEST_TENANT_ID,
          name: 'Flat Rate',
          code: 'flat_rate',
          providerKey: 'flat-rate',
          metadata: persisted[0].metadata,
          providerSettings: (persisted[0].metadata as Record<string, unknown>).providerSettings,
        },
      },
    })
    expect(JSON.stringify(logPayload)).not.toContain(FAKE_SHIPPING_SECRET)
  })
})
