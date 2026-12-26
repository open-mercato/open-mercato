/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import {
  clearPaymentGatewayDescriptors,
  registerPaymentGatewayDescriptor,
} from '@open-mercato/shared/modules/payment_gateways/types'
import type { CheckoutLink } from '../../data/entities'
import { serializeTemplateOrLink } from '../../lib/utils'
import {
  buildSelectiveLinkedLinkSnapshot,
  captureLinkSnapshot,
  captureTemplateSnapshot,
  restoreLinkFromSnapshot,
} from '../shared'

const ORG_ID = '123e4567-e89b-12d3-a456-426614174000'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const LINK_ID = '123e4567-e89b-12d3-a456-426614174010'
const TEMPLATE_ID = '123e4567-e89b-12d3-a456-426614174020'
const SALES_CHANNEL_ID = '123e4567-e89b-12d3-a456-426614174030'
const OTHER_SALES_CHANNEL_ID = '123e4567-e89b-12d3-a456-426614174031'

const mockFindOneWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('../../lib/gatewayProviderAvailability', () => ({
  ensureGatewayProviderConfigured: jest.fn(async () => undefined),
  getGatewayProviderConfigurationMessageKey: jest.fn(() => null),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  setCustomFieldsIfAny: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
  buildCustomFieldResetMap: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('../../events', () => ({
  emitCheckoutEvent: jest.fn(async () => undefined),
}))

import '../links'
import '../templates'

const ACTIVE_CURRENCIES: Record<string, number> = { USD: 2, EUR: 2, JPY: 0 }

function columns(amount: string, currencyCode: string, currencyDecimalPlaces: number): MoneyColumns {
  return Object.assign(new MoneyColumns(), { amount, currencyCode, currencyDecimalPlaces })
}

function makeContext(record: Record<string, unknown> | null = null) {
  const created: Array<Record<string, unknown>> = []
  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      const row = { id: LINK_ID, ...data }
      created.push(row)
      return row
    }),
    persist: jest.fn(),
    findOne: jest.fn(async (_entity: unknown, where: Record<string, unknown>) => (where.slug ? null : record)),
    flush: jest.fn(async () => undefined),
  }
  const services: Record<string, unknown> = {
    em,
    dataEngine: {},
    paymentGatewayDescriptorService: {},
    currencyPrecisionService: {
      getCurrency: async ({ code }: { code: string }) =>
        code in ACTIVE_CURRENCIES ? { code, decimalPlaces: ACTIVE_CURRENCIES[code], symbol: null } : null,
      getDecimalPlaces: async ({ code }: { code: string }) => ACTIVE_CURRENCIES[code] ?? null,
    },
  }
  const ctx = {
    container: {
      resolve: (name: string) => {
        if (!(name in services)) throw new Error(`[internal] missing ${name}`)
        return services[name]
      },
    },
    auth: { sub: 'user-1', orgId: ORG_ID, tenantId: TENANT_ID },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  } as unknown as CommandRuntimeContext
  return { ctx, created, em }
}

function storedLink(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: LINK_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    name: 'Cart link',
    title: null,
    slug: 'cart-link',
    templateId: null,
    status: 'draft',
    isLocked: false,
    completionCount: 0,
    activeReservationCount: 0,
    pricingMode: 'fixed',
    checkoutType: 'simple_checkout',
    themeMode: 'auto',
    gatewayProviderKey: 'mock',
    gatewaySettings: {},
    fixedPriceAmount: null,
    fixedPriceCurrencyCode: null,
    fixedPriceOriginalAmount: null,
    customAmountMin: null,
    customAmountMax: null,
    customAmountCurrencyCode: null,
    priceListItems: null,
    passwordHash: null,
    salesChannelId: SALES_CHANNEL_ID,
    flatRateShipping: columns('9.9', 'USD', 2),
    flatRateShippingLabel: 'Courier',
    flatRateShippingTaxRate: '23',
    updatedAt: new Date('2026-06-01T10:00:00.000Z'),
    createdAt: new Date('2026-06-01T09:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

async function execute(commandId: string, input: Record<string, unknown>, ctx: CommandRuntimeContext) {
  const handler = commandRegistry.get(commandId)
  if (!handler) throw new Error(`[internal] command ${commandId} not registered`)
  return handler.execute(input, ctx)
}

const simpleLinkInput = {
  name: 'Cart link',
  checkoutType: 'simple_checkout',
  gatewayProviderKey: 'mock',
}

describe('link settings write path', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearPaymentGatewayDescriptors()
  })

  afterEach(() => clearPaymentGatewayDescriptors())

  it('stores the link settings on create with the currency precision of the flat rate', async () => {
    const { ctx, created } = makeContext()
    await execute('checkout.link.create', {
      ...simpleLinkInput,
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShipping: { amount: '9.90', currencyCode: 'usd' },
      flatRateShippingLabel: 'Courier',
      flatRateShippingTaxRate: '23.00',
    }, ctx)

    expect(created[0]).toMatchObject({
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShippingLabel: 'Courier',
      flatRateShippingTaxRate: '23',
      pricingMode: 'fixed',
      checkoutType: 'simple_checkout',
    })
    expect(created[0]?.flatRateShipping).toBeInstanceOf(MoneyColumns)
    expect(created[0]?.flatRateShipping).toMatchObject({ amount: '9.9', currencyCode: 'USD', currencyDecimalPlaces: 2 })
  })

  it('stores no flat rate when none is sent', async () => {
    const { ctx, created } = makeContext()
    await execute('checkout.link.create', simpleLinkInput, ctx)
    expect(created[0]?.flatRateShipping).toBeNull()
  })

  it.each([
    ['an unknown or inactive currency', { amount: '5', currencyCode: 'GBP' }],
    ['more decimals than the currency allows', { amount: '5.555', currencyCode: 'USD' }],
    ['decimals on a zero-decimal currency', { amount: '500.5', currencyCode: 'JPY' }],
  ])('answers 400 for a flat rate in %s', async (_label, flatRateShipping) => {
    const { ctx, em } = makeContext()
    await expect(execute('checkout.link.create', { ...simpleLinkInput, flatRateShipping }, ctx)).rejects.toMatchObject({
      status: 400,
      body: { fieldErrors: { flatRateShipping: 'checkout.validation.flatRateShipping.invalid' } },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('answers 422 for a flat rate in a currency the gateway does not support', async () => {
    registerPaymentGatewayDescriptor({ providerKey: 'mock', label: 'Mock', sessionConfig: { supportedCurrencies: ['EUR'] } })
    const { ctx, em } = makeContext()
    await expect(execute('checkout.link.create', {
      ...simpleLinkInput,
      flatRateShipping: { amount: '5', currencyCode: 'USD' },
    }, ctx)).rejects.toMatchObject({ status: 422 })
    expect(em.persist).not.toHaveBeenCalled()

    await expect(execute('checkout.template.create', {
      ...simpleLinkInput,
      flatRateShipping: { amount: '5', currencyCode: 'USD' },
    }, ctx)).rejects.toMatchObject({ status: 422 })
  })

  it('answers 422 when a link update moves to a gateway that does not support the stored flat-rate currency', async () => {
    registerPaymentGatewayDescriptor({ providerKey: 'eur_only', label: 'EUR only', sessionConfig: { supportedCurrencies: ['EUR'] } })
    const link = storedLink()
    mockFindOneWithDecryption.mockResolvedValue(link)
    const { ctx } = makeContext(link)
    await expect(execute('checkout.link.update', { id: LINK_ID, gatewayProviderKey: 'eur_only' }, ctx)).rejects.toMatchObject({ status: 422 })
    expect(link.gatewayProviderKey).toBe('mock')
  })

  it('answers 422 when a template update sets a flat rate the stored gateway does not support', async () => {
    registerPaymentGatewayDescriptor({ providerKey: 'eur_only', label: 'EUR only', sessionConfig: { supportedCurrencies: ['EUR'] } })
    const template = storedLink({ id: TEMPLATE_ID, gatewayProviderKey: 'eur_only' })
    delete template.slug
    mockFindOneWithDecryption.mockResolvedValue(template)
    const { ctx } = makeContext(template)
    await expect(execute('checkout.template.update', {
      id: TEMPLATE_ID,
      flatRateShipping: { amount: '5', currencyCode: 'USD' },
    }, ctx)).rejects.toMatchObject({ status: 422 })
    expect(template.flatRateShipping).toMatchObject({ amount: '9.9', currencyCode: 'USD' })
  })

  it('updates, clears and keeps the link settings on update', async () => {
    const link = storedLink()
    mockFindOneWithDecryption.mockResolvedValue(link)
    const { ctx } = makeContext(link)

    await execute('checkout.link.update', { id: LINK_ID, name: 'Renamed' }, ctx)
    expect(link.flatRateShipping).toMatchObject({ amount: '9.9', currencyCode: 'USD', currencyDecimalPlaces: 2 })
    expect(link.salesChannelId).toBe(SALES_CHANNEL_ID)

    await execute('checkout.link.update', {
      id: LINK_ID,
      salesChannelId: OTHER_SALES_CHANNEL_ID,
      flatRateShipping: { amount: '12', currencyCode: 'EUR' },
      flatRateShippingTaxRate: '8',
    }, ctx)
    expect(link).toMatchObject({ salesChannelId: OTHER_SALES_CHANNEL_ID, flatRateShippingTaxRate: '8' })
    expect(link.flatRateShipping).toMatchObject({ amount: '12', currencyCode: 'EUR', currencyDecimalPlaces: 2 })

    await execute('checkout.link.update', { id: LINK_ID, flatRateShipping: null, flatRateShippingLabel: null }, ctx)
    expect(link.flatRateShipping).toBeNull()
    expect(link.flatRateShippingLabel).toBeNull()
  })

  it('stores the link settings on template create and update', async () => {
    const { ctx, created } = makeContext()
    await execute('checkout.template.create', {
      ...simpleLinkInput,
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShipping: { amount: '7.5', currencyCode: 'EUR' },
      flatRateShippingTaxRate: '19',
    }, ctx)
    expect(created[0]).toMatchObject({ salesChannelId: SALES_CHANNEL_ID, flatRateShippingTaxRate: '19' })
    expect(created[0]?.flatRateShipping).toMatchObject({ amount: '7.5', currencyCode: 'EUR', currencyDecimalPlaces: 2 })

    const template = storedLink({ id: TEMPLATE_ID, slug: undefined, completionCount: undefined })
    delete template.slug
    mockFindOneWithDecryption.mockResolvedValue(template)
    const { ctx: updateCtx } = makeContext(template)
    await execute('checkout.template.update', { id: TEMPLATE_ID, flatRateShipping: { amount: '3', currencyCode: 'JPY' } }, updateCtx)
    expect(template.flatRateShipping).toMatchObject({ amount: '3', currencyCode: 'JPY', currencyDecimalPlaces: 0 })
  })

  it('copies the template link settings onto a link created from it', async () => {
    const template = storedLink({ id: TEMPLATE_ID })
    delete template.slug
    mockFindOneWithDecryption.mockResolvedValue(template)
    const { ctx, created } = makeContext()
    await execute('checkout.link.create', { ...simpleLinkInput, templateId: TEMPLATE_ID }, ctx)
    expect(created[0]).toMatchObject({
      templateId: TEMPLATE_ID,
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShippingLabel: 'Courier',
      flatRateShippingTaxRate: '23',
    })
    expect(created[0]?.flatRateShipping).toMatchObject({ amount: '9.9', currencyCode: 'USD', currencyDecimalPlaces: 2 })
  })

  it('undoing a link update restores the previous link settings with their precision', async () => {
    const before = captureLinkSnapshot(storedLink({ flatRateShipping: columns('1.234', 'BHD', 3) }) as unknown as CheckoutLink)
    const live = storedLink({ salesChannelId: null, flatRateShipping: null, flatRateShippingLabel: null, flatRateShippingTaxRate: null })
    const { ctx, em } = makeContext(live)
    const handler = commandRegistry.get('checkout.link.update')
    if (!handler?.undo) throw new Error('[internal] checkout.link.update has no undo handler')
    await handler.undo({ input: {}, ctx, logEntry: { commandPayload: { undo: { before, after: null } } } as CommandUndoLogEntry } as never)

    expect(em.flush).toHaveBeenCalled()
    expect(live).toMatchObject({ salesChannelId: SALES_CHANNEL_ID, flatRateShippingLabel: 'Courier', flatRateShippingTaxRate: '23' })
    expect(live.flatRateShipping).toMatchObject({ amount: '1.234', currencyCode: 'BHD', currencyDecimalPlaces: 3 })
  })

  it('undoing a link update restores no flat rate when the previous snapshot had none', async () => {
    const before = captureLinkSnapshot(storedLink({ flatRateShipping: null }) as unknown as CheckoutLink)
    const live = storedLink()
    const { ctx } = makeContext(live)
    const handler = commandRegistry.get('checkout.link.update')
    await handler!.undo!({ input: {}, ctx, logEntry: { commandPayload: { undo: { before, after: null } } } as CommandUndoLogEntry } as never)
    expect(live.flatRateShipping).toBeNull()
  })
})

describe('link settings serialization and template propagation', () => {
  it('serializes the flat rate as amount and currency code', () => {
    const view = serializeTemplateOrLink(storedLink() as unknown as CheckoutLink)
    expect(view).toMatchObject({
      salesChannelId: SALES_CHANNEL_ID,
      flatRateShipping: { amount: '9.9', currencyCode: 'USD' },
      flatRateShippingLabel: 'Courier',
      flatRateShippingTaxRate: '23',
    })
    expect(serializeTemplateOrLink(storedLink({
      salesChannelId: null,
      flatRateShipping: null,
      flatRateShippingLabel: null,
      flatRateShippingTaxRate: null,
    }) as unknown as CheckoutLink)).toMatchObject({
      salesChannelId: null,
      flatRateShipping: null,
      flatRateShippingLabel: null,
      flatRateShippingTaxRate: null,
    })
  })

  it('propagates changed template link settings to a link that still matches the template', () => {
    const before = captureTemplateSnapshot(storedLink({ id: TEMPLATE_ID }) as unknown as CheckoutLink)
    const after = captureTemplateSnapshot(storedLink({
      id: TEMPLATE_ID,
      salesChannelId: OTHER_SALES_CHANNEL_ID,
      flatRateShipping: columns('15', 'EUR', 2),
      flatRateShippingLabel: 'Express',
      flatRateShippingTaxRate: '7',
    }) as unknown as CheckoutLink)
    const link = captureLinkSnapshot(storedLink({ templateId: TEMPLATE_ID }) as unknown as CheckoutLink)

    const result = buildSelectiveLinkedLinkSnapshot(link, before, after)

    expect(result.changed).toBe(true)
    expect(result.snapshot).toMatchObject({
      salesChannelId: OTHER_SALES_CHANNEL_ID,
      flatRateShipping: { amount: '15', currencyCode: 'EUR' },
      flatRateShippingLabel: 'Express',
      flatRateShippingTaxRate: '7',
    })
    const target = {} as CheckoutLink
    restoreLinkFromSnapshot(target, result.snapshot)
    expect(target.salesChannelId).toBe(OTHER_SALES_CHANNEL_ID)
    expect(target.flatRateShipping).toBeInstanceOf(MoneyColumns)
    expect(target.flatRateShipping).toMatchObject({ amount: '15', currencyCode: 'EUR', currencyDecimalPlaces: 2 })
  })

  it('keeps link settings the link has overridden', () => {
    const before = captureTemplateSnapshot(storedLink({ id: TEMPLATE_ID }) as unknown as CheckoutLink)
    const after = captureTemplateSnapshot(storedLink({
      id: TEMPLATE_ID,
      salesChannelId: OTHER_SALES_CHANNEL_ID,
      flatRateShipping: columns('15', 'EUR', 2),
    }) as unknown as CheckoutLink)
    const link = captureLinkSnapshot(storedLink({
      templateId: TEMPLATE_ID,
      salesChannelId: null,
      flatRateShipping: columns('4', 'USD', 2),
    }) as unknown as CheckoutLink)

    const result = buildSelectiveLinkedLinkSnapshot(link, before, after)

    expect(result.changed).toBe(false)
    const target = {} as CheckoutLink
    restoreLinkFromSnapshot(target, result.snapshot)
    expect(target.salesChannelId).toBeNull()
    expect(target.flatRateShipping).toMatchObject({ amount: '4', currencyCode: 'USD', currencyDecimalPlaces: 2 })
  })

  it('clears the link flat rate when the template removes it', () => {
    const before = captureTemplateSnapshot(storedLink({ id: TEMPLATE_ID }) as unknown as CheckoutLink)
    const after = captureTemplateSnapshot(storedLink({ id: TEMPLATE_ID, flatRateShipping: null }) as unknown as CheckoutLink)
    const link = captureLinkSnapshot(storedLink({ templateId: TEMPLATE_ID }) as unknown as CheckoutLink)

    const result = buildSelectiveLinkedLinkSnapshot(link, before, after)

    expect(result.changed).toBe(true)
    const target = {} as CheckoutLink
    restoreLinkFromSnapshot(target, result.snapshot)
    expect(target.flatRateShipping).toBeNull()
  })
})
