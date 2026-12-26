/** @jest-environment node */
const mockGetAllIntegrations = jest.fn()
jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  getAllIntegrations: () => mockGetAllIntegrations(),
}))

const mockReportTelemetryError = jest.fn()
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))

const mockFindOneWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { snapshotMoney, type MoneySnapshot } from '@open-mercato/shared/lib/money'
import type { CheckoutSessionAddress } from '../../data/validators'
import {
  CHECKOUT_FLAT_RATE_LABEL_KEY,
  computeDeliveryOptions,
  resolveDeliveryOptionLabel,
  type DeliveryQuoteSession,
  type QuotedDeliveryOption,
} from '../deliveryRateQuote'

const TENANT_ID = 'tenant-1'
const ORG_ID = 'org-1'
const STORE_ID = 'store-1'

const DECIMAL_PLACES: Record<string, number> = { EUR: 2, USD: 2, PLN: 2, JPY: 0, KWD: 3 }

const shippingAddress: CheckoutSessionAddress = {
  addressLine1: 'ul. Marszałkowska 10',
  city: 'Warszawa',
  postalCode: '00-001',
  country: 'PL',
}

const warehouseAddress = { addressLine1: 'ul. Długa 1', city: 'Kraków', postalCode: '31-147', country: 'PL' }

type ContainerOptions = {
  carrierRates?: Record<string, unknown>
  shippingCarrierService?: unknown
  wmsWarehouseLookupService?: unknown
  integrationStateService?: unknown
  enabledIntegrations?: string[]
  currencyPrecisionService?: unknown
}

function makeContainer(options: ContainerOptions = {}) {
  const calculateRates = jest.fn(async (input: { providerKey: string }) => {
    const entry = options.carrierRates?.[input.providerKey]
    if (entry instanceof Error) throw entry
    return entry ?? []
  })
  const getPrimaryWarehouseAddress = jest.fn(async () => warehouseAddress)
  const enabled = new Set(options.enabledIntegrations ?? ['carrier_inpost', 'carrier_mock'])
  const isEnabled = jest.fn(async (integrationId: string) => enabled.has(integrationId))
  const resolveEnabledStates = jest.fn(async (integrationIds: readonly string[]) =>
    new Map(integrationIds.map((integrationId) => [integrationId, enabled.has(integrationId)])),
  )
  const registrations: Record<string, unknown> = {
    em: {},
    shippingCarrierService: 'shippingCarrierService' in options ? options.shippingCarrierService : { calculateRates },
    wmsWarehouseLookupService:
      'wmsWarehouseLookupService' in options ? options.wmsWarehouseLookupService : { getPrimaryWarehouseAddress },
    integrationStateService: 'integrationStateService' in options ? options.integrationStateService : { isEnabled, resolveEnabledStates },
    currencyPrecisionService:
      'currencyPrecisionService' in options
        ? options.currencyPrecisionService
        : {
            getCurrency: async ({ code }: { code: string }) =>
              code in DECIMAL_PLACES ? { code, decimalPlaces: DECIMAL_PLACES[code], symbol: null } : null,
            getDecimalPlaces: async ({ code }: { code: string }) => DECIMAL_PLACES[code] ?? null,
          },
  }
  return {
    calculateRates,
    getPrimaryWarehouseAddress,
    isEnabled,
    resolveEnabledStates,
    container: {
      resolve: jest.fn((name: string) => {
        if (registrations[name] === undefined) {
          const error = new Error(`Could not resolve '${name}'.`)
          error.name = 'AwilixResolutionError'
          throw error
        }
        return registrations[name]
      }),
    },
  }
}

function makeSession(overrides: Partial<DeliveryQuoteSession> = {}): DeliveryQuoteSession {
  return {
    id: 'session-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    storeId: STORE_ID,
    currencyCode: 'PLN',
    shippingAddress,
    ...overrides,
  }
}

function storeContext(shipping: unknown, storeId = STORE_ID) {
  return { store: { id: storeId, settings: { shipping } }, channel: null, tenantId: TENANT_ID, organizationId: ORG_ID }
}

function snapshot(amount: string, currencyCode: string, currencyDecimalPlaces = DECIMAL_PLACES[currencyCode]): MoneySnapshot {
  return { amount, currencyCode, currencyDecimalPlaces }
}

type OptionView = Omit<QuotedDeliveryOption, 'cost'> & { cost: MoneySnapshot }

function view(options: QuotedDeliveryOption[]): OptionView[] {
  return options.map((option) => ({ ...option, cost: snapshotMoney(option.cost) }))
}

const plnFlatRate = storeContext({ flatRate: snapshot('14.90', 'PLN'), taxRate: '23' })

function rate(overrides: Record<string, unknown> = {}) {
  return { serviceCode: 'locker', serviceName: 'Paczkomat', amount: 12.99, currencyCode: 'PLN', estimatedDays: 2, ...overrides }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAllIntegrations.mockReturnValue([
    { id: 'carrier_inpost', title: 'InPost', hub: 'shipping_carriers', providerKey: 'inpost' },
    { id: 'carrier_mock', title: 'Mock', hub: 'shipping_carriers', providerKey: 'mock_carrier' },
    { id: 'gateway_stripe', title: 'Stripe', hub: 'payment_gateways', providerKey: 'stripe' },
  ])
})

describe('computeDeliveryOptions (§5.3)', () => {
  it('returns carrier rates from every enabled shipping integration, quoted with the default parcel', async () => {
    const { container, calculateRates } = makeContainer({
      carrierRates: { inpost: [rate()], mock_carrier: [rate({ serviceCode: 'standard', serviceName: 'Mock Standard', amount: 9 })] },
    })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(view(options)).toEqual<OptionView[]>([
      {
        deliveryMethodCode: 'inpost:locker',
        providerKey: 'inpost',
        serviceCode: 'locker',
        label: 'Paczkomat',
        labelKey: null,
        cost: snapshot('12.99', 'PLN'),
        estimatedDays: 2,
        source: 'carrier',
        taxRate: '23',
      },
      {
        deliveryMethodCode: 'mock_carrier:standard',
        providerKey: 'mock_carrier',
        serviceCode: 'standard',
        label: 'Mock Standard',
        labelKey: null,
        cost: snapshot('9', 'PLN'),
        estimatedDays: 2,
        source: 'carrier',
        taxRate: '23',
      },
    ])
    expect(calculateRates).toHaveBeenCalledTimes(2)
    expect(calculateRates).toHaveBeenCalledWith({
      providerKey: 'inpost',
      origin: { line1: 'ul. Długa 1', city: 'Kraków', postalCode: '31-147', countryCode: 'PL' },
      destination: { line1: 'ul. Marszałkowska 10', city: 'Warszawa', postalCode: '00-001', countryCode: 'PL' },
      packages: [{ weightKg: 1, lengthCm: 30, widthCm: 20, heightCm: 10 }],
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
    })
  })

  it('falls back to the store flat rate when no provider is enabled', async () => {
    const { container, calculateRates } = makeContainer({ enabledIntegrations: [] })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(view(options)).toEqual<OptionView[]>([
      {
        deliveryMethodCode: 'flat_rate',
        providerKey: null,
        serviceCode: null,
        label: CHECKOUT_FLAT_RATE_LABEL_KEY,
        labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY,
        cost: snapshot('14.9', 'PLN'),
        estimatedDays: null,
        source: 'flat_rate',
        taxRate: '23',
      },
    ])
    expect(calculateRates).not.toHaveBeenCalled()
  })

  it('never calls a provider whose integration is not enabled', async () => {
    const { container, calculateRates } = makeContainer({
      enabledIntegrations: ['carrier_mock'],
      carrierRates: { inpost: [rate()], mock_carrier: [rate({ serviceCode: 'standard' })] },
    })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(calculateRates).toHaveBeenCalledTimes(1)
    expect(calculateRates.mock.calls[0][0]).toMatchObject({ providerKey: 'mock_carrier' })
    expect(options.map((option) => option.deliveryMethodCode)).toEqual(['mock_carrier:standard'])
  })

  it('calls no carrier without integrationStateService', async () => {
    const { container, calculateRates } = makeContainer({ integrationStateService: undefined, carrierRates: { inpost: [rate()] } })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(calculateRates).not.toHaveBeenCalled()
    expect(options.map((option) => option.source)).toEqual(['flat_rate'])
  })

  it('reads every shipping integration state in one scoped batch, never one read per integration', async () => {
    const { container, isEnabled, resolveEnabledStates } = makeContainer({
      carrierRates: { inpost: [rate()], mock_carrier: [rate({ serviceCode: 'standard' })] },
    })

    await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(resolveEnabledStates).toHaveBeenCalledTimes(1)
    expect(resolveEnabledStates).toHaveBeenCalledWith(['carrier_inpost', 'carrier_mock'], { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(isEnabled).not.toHaveBeenCalled()
  })

  it('offers one provider once when two enabled integrations share its provider key', async () => {
    mockGetAllIntegrations.mockReturnValue([
      { id: 'carrier_inpost', title: 'InPost', hub: 'shipping_carriers', providerKey: 'inpost' },
      { id: 'carrier_inpost_v2', title: 'InPost v2', hub: 'shipping_carriers', providerKey: 'inpost' },
    ])
    const { container, calculateRates } = makeContainer({
      enabledIntegrations: ['carrier_inpost', 'carrier_inpost_v2'],
      carrierRates: { inpost: [rate()] },
    })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(calculateRates).toHaveBeenCalledTimes(1)
    expect(options.map((option) => option.deliveryMethodCode)).toEqual(['inpost:locker'])
  })

  it('reports a failed batched state read once and offers the flat rate', async () => {
    const resolveEnabledStates = jest.fn(async () => {
      throw new Error('state read failed')
    })
    const isEnabled = jest.fn(async () => true)
    const { container, calculateRates } = makeContainer({
      integrationStateService: { isEnabled, resolveEnabledStates },
      carrierRates: { inpost: [rate()] },
    })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(calculateRates).not.toHaveBeenCalled()
    expect(isEnabled).not.toHaveBeenCalled()
    expect(options.map((option) => option.source)).toEqual(['flat_rate'])
    expect(mockReportTelemetryError).toHaveBeenCalledTimes(1)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        code: 'checkout.delivery_integration_state_failed',
        attributes: expect.objectContaining({ integrationId: 'carrier_inpost,carrier_mock' }),
      }),
    )
  })

  it('skips and reports a provider whose integration state cannot be read', async () => {
    const isEnabled = jest.fn(async (integrationId: string) => {
      if (integrationId === 'carrier_inpost') throw new Error('state read failed')
      return true
    })
    const { container, calculateRates } = makeContainer({
      integrationStateService: { isEnabled },
      carrierRates: { inpost: [rate()], mock_carrier: [rate({ serviceCode: 'standard' })] },
    })

    const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

    expect(calculateRates).toHaveBeenCalledTimes(1)
    expect(options.map((option) => option.deliveryMethodCode)).toEqual(['mock_carrier:standard'])
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'checkout.delivery_integration_state_failed', attributes: expect.objectContaining({ integrationId: 'carrier_inpost' }) }),
    )
  })

  it('offers only the flat rate without wms, and when the warehouse lookup throws', async () => {
    const withoutWms = makeContainer({ wmsWarehouseLookupService: undefined, carrierRates: { inpost: [rate()] } })
    await expect(computeDeliveryOptions(withoutWms.container, { session: makeSession(), storeContext: plnFlatRate }))
      .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
    expect(withoutWms.calculateRates).not.toHaveBeenCalled()

    const throwing = makeContainer({
      wmsWarehouseLookupService: { getPrimaryWarehouseAddress: jest.fn(async () => { throw new Error('db down') }) },
      carrierRates: { inpost: [rate()] },
    })
    await expect(computeDeliveryOptions(throwing.container, { session: makeSession(), storeContext: plnFlatRate }))
      .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
    expect(throwing.calculateRates).not.toHaveBeenCalled()
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'checkout', code: 'checkout.delivery_origin_read_failed' }),
    )
  })

  it('offers only the flat rate when the primary warehouse has no full address', async () => {
    const { container, calculateRates } = makeContainer({
      wmsWarehouseLookupService: { getPrimaryWarehouseAddress: jest.fn(async () => null) },
      carrierRates: { inpost: [rate()] },
    })

    await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate }))
      .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
    expect(calculateRates).not.toHaveBeenCalled()
  })

  it('offers the flat rate without a carrier call or a warehouse read when the session has no complete shipping address', async () => {
    for (const address of [null, { ...shippingAddress, postalCode: ' ' }]) {
      const { container, calculateRates, getPrimaryWarehouseAddress } = makeContainer({ carrierRates: { inpost: [rate()] } })
      await expect(
        computeDeliveryOptions(container, { session: makeSession({ shippingAddress: address }), storeContext: plnFlatRate }),
      ).resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
      expect(calculateRates).not.toHaveBeenCalled()
      expect(getPrimaryWarehouseAddress).not.toHaveBeenCalled()
    }
  })

  it('falls back to the flat rate when every carrier fails, and skips only the failing one otherwise (R10)', async () => {
    const allFail = makeContainer({ carrierRates: { inpost: new Error('timeout'), mock_carrier: new Error('500') } })
    await expect(computeDeliveryOptions(allFail.container, { session: makeSession(), storeContext: plnFlatRate }))
      .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])

    const oneFails = makeContainer({ carrierRates: { inpost: new Error('timeout'), mock_carrier: [rate({ serviceCode: 'standard' })] } })
    const options = await computeDeliveryOptions(oneFails.container, { session: makeSession(), storeContext: plnFlatRate })
    expect(options.map((option) => option.deliveryMethodCode)).toEqual(['mock_carrier:standard'])
    expect(mockReportTelemetryError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ code: 'checkout.delivery_carrier_quote_failed', attributes: expect.objectContaining({ providerKey: 'inpost' }) }),
    )
  })

  it('answers 422 delivery_unavailable when neither a carrier rate nor a flat rate exists', async () => {
    const { container } = makeContainer({ enabledIntegrations: [] })

    await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: storeContext(undefined) }))
      .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
  })

  it('answers 422 without shipping_carriers and without a flat rate', async () => {
    const { container } = makeContainer({ shippingCarrierService: undefined })

    await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: null }))
      .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
  })

  describe('currency', () => {
    it('drops a carrier rate in another currency and falls through to the flat rate', async () => {
      const { container } = makeContainer({ carrierRates: { inpost: [rate({ currencyCode: 'EUR' })] } })

      await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate }))
        .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
    })

    it('keeps a matching carrier rate beside a mismatched one from another provider', async () => {
      const { container } = makeContainer({
        carrierRates: { inpost: [rate({ currencyCode: 'USD' })], mock_carrier: [rate({ serviceCode: 'standard', amount: 7.5 })] },
      })

      const options = await computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate })

      expect(view(options)).toEqual([
        expect.objectContaining({ deliveryMethodCode: 'mock_carrier:standard', cost: snapshot('7.5', 'PLN') }),
      ])
    })

    it('answers 422 when every carrier rate is in another currency and there is no flat rate', async () => {
      const { container } = makeContainer({ carrierRates: { inpost: [rate({ currencyCode: 'EUR' })] } })

      await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: null }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it('drops a store flat rate in another currency', async () => {
      const { container } = makeContainer({ enabledIntegrations: [] })

      await expect(
        computeDeliveryOptions(container, {
          session: makeSession(),
          storeContext: storeContext({ flatRate: snapshot('9.99', 'EUR') }),
        }),
      ).rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it('answers 422 and reports the error when the session currency cannot be resolved', async () => {
      const { container, calculateRates } = makeContainer({ carrierRates: { inpost: [rate({ currencyCode: 'XXX' })] } })

      await expect(
        computeDeliveryOptions(container, { session: makeSession({ currencyCode: 'XXX' }), storeContext: plnFlatRate }),
      ).rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
      expect(mockReportTelemetryError).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ module: 'checkout', code: 'checkout.delivery_currency_unresolved' }),
      )
      expect(calculateRates).not.toHaveBeenCalled()
    })
  })

  describe('amounts', () => {
    it('rounds a carrier number half-up to the currency places (JPY 0, KWD 3)', async () => {
      const jpy = makeContainer({ carrierRates: { inpost: [rate({ currencyCode: 'JPY', amount: 1234.5 })] } })
      const jpyOptions = await computeDeliveryOptions(jpy.container, { session: makeSession({ currencyCode: 'JPY' }), storeContext: null })
      expect(view(jpyOptions)).toEqual([expect.objectContaining({ cost: snapshot('1235', 'JPY') })])

      const kwd = makeContainer({ carrierRates: { inpost: [rate({ currencyCode: 'KWD', amount: 2.0005 })] } })
      const kwdOptions = await computeDeliveryOptions(kwd.container, { session: makeSession({ currencyCode: 'KWD' }), storeContext: null })
      expect(view(kwdOptions)).toEqual([expect.objectContaining({ cost: snapshot('2.001', 'KWD') })])
    })

    it('drops a carrier rate with a negative or non-numeric amount', async () => {
      const { container } = makeContainer({
        carrierRates: { inpost: [rate({ amount: -1 }), rate({ serviceCode: 'courier', amount: Number.NaN })] },
      })

      await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: plnFlatRate }))
        .resolves.toEqual([expect.objectContaining({ source: 'flat_rate' })])
    })

    it('drops a flat rate snapshot with more decimal places than the session currency now allows', async () => {
      const { container } = makeContainer({ enabledIntegrations: [] })

      await expect(
        computeDeliveryOptions(container, {
          session: makeSession(),
          storeContext: storeContext({ flatRate: snapshot('9.999', 'PLN', 3) }),
        }),
      ).rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it('restores the flat rate snapshot as Money in the session currency', async () => {
      const { container } = makeContainer({ enabledIntegrations: [] })

      const options = await computeDeliveryOptions(container, {
        session: makeSession(),
        storeContext: storeContext({ flatRate: snapshot('10', 'PLN') }),
      })

      expect(options[0].cost.currency).toMatchObject({ code: 'PLN', decimalPlaces: 2 })
      expect(view(options)).toEqual([expect.objectContaining({ cost: snapshot('10', 'PLN'), taxRate: null })])
    })
  })

  describe('store flat-rate fallback', () => {
    it('applies no fallback when the request store is not the session store', async () => {
      const { container } = makeContainer({ enabledIntegrations: [] })
      const otherStore = storeContext({ flatRate: snapshot('14.90', 'PLN') }, 'store-other')

      await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: otherStore }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it('applies no fallback to a session without a store', async () => {
      const { container } = makeContainer({ enabledIntegrations: [] })

      await expect(computeDeliveryOptions(container, { session: makeSession({ storeId: null }), storeContext: plnFlatRate }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it.each([
      ['a JSON object of an unexpected shape', { amount: 'abc', currencyCode: 'PLN', currencyDecimalPlaces: 2 }],
      ['an unresolved MoneyInput without the snapshot precision', { amount: '14.90', currencyCode: 'PLN' }],
    ])('ignores a stored flat rate that is %s', async (_label, flatRate) => {
      const { container } = makeContainer({ enabledIntegrations: [] })
      const malformed = { store: { id: STORE_ID, settings: { shipping: { flatRate } } }, channel: null }

      await expect(computeDeliveryOptions(container, { session: makeSession(), storeContext: malformed }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })
  })

  describe('link flat rate', () => {
    const LINK_ID = 'link-1'
    const linkSession = (overrides: Partial<DeliveryQuoteSession> = {}) => makeSession({ storeId: null, linkId: LINK_ID, ...overrides })

    function linkRow(overrides: Record<string, unknown> = {}) {
      return {
        id: LINK_ID,
        flatRateShipping: snapshot('19.99', 'PLN'),
        flatRateShippingLabel: null,
        flatRateShippingTaxRate: '8',
        ...overrides,
      }
    }

    it('offers the link flat rate with the link tax rate when no carrier answers, reading the link once in its scope', async () => {
      mockFindOneWithDecryption.mockResolvedValue(linkRow())
      const { container } = makeContainer({ enabledIntegrations: [] })

      const options = await computeDeliveryOptions(container, { session: linkSession(), storeContext: null })

      expect(view(options)).toEqual<OptionView[]>([
        {
          deliveryMethodCode: 'flat_rate',
          providerKey: null,
          serviceCode: null,
          label: CHECKOUT_FLAT_RATE_LABEL_KEY,
          labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY,
          cost: snapshot('19.99', 'PLN'),
          estimatedDays: null,
          source: 'flat_rate',
          taxRate: '8',
        },
      ])
      expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
      expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
        {},
        expect.anything(),
        { id: LINK_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
        undefined,
        { tenantId: TENANT_ID, organizationId: ORG_ID },
      )
    })

    it('gives every carrier option the link tax rate', async () => {
      mockFindOneWithDecryption.mockResolvedValue(linkRow())
      const { container } = makeContainer({
        carrierRates: { inpost: [rate()], mock_carrier: [rate({ serviceCode: 'standard', amount: 9 })] },
      })

      const options = await computeDeliveryOptions(container, { session: linkSession(), storeContext: null })

      expect(options.map((option) => [option.deliveryMethodCode, option.taxRate])).toEqual([
        ['inpost:locker', '8'],
        ['mock_carrier:standard', '8'],
      ])
    })

    it('uses the link label for the flat rate and keeps the label key', async () => {
      mockFindOneWithDecryption.mockResolvedValue(linkRow({ flatRateShippingLabel: '  Kurier DPD  ' }))
      const { container } = makeContainer({ enabledIntegrations: [] })

      const [option] = await computeDeliveryOptions(container, { session: linkSession(), storeContext: null })

      expect(option).toMatchObject({ label: 'Kurier DPD', labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY })
      expect(resolveDeliveryOptionLabel(option, (key) => `t(${key})`)).toBe('Kurier DPD')
    })

    it.each([
      ['in another currency than the session', snapshot('4.99', 'EUR')],
      ['negative', snapshot('-1.00', 'PLN')],
      ['more precise than the session currency', snapshot('9.999', 'PLN', 3)],
      ['missing', null],
    ])('drops a link flat rate that is %s', async (_label, flatRateShipping) => {
      mockFindOneWithDecryption.mockResolvedValue(linkRow({ flatRateShipping }))
      const { container } = makeContainer({ enabledIntegrations: [] })

      await expect(computeDeliveryOptions(container, { session: linkSession(), storeContext: null }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })

    it('never reads the store settings for a link session', async () => {
      mockFindOneWithDecryption.mockResolvedValue(linkRow({ flatRateShipping: null, flatRateShippingTaxRate: null }))
      const { container } = makeContainer({ enabledIntegrations: [] })
      const session = linkSession({ storeId: STORE_ID })

      await expect(computeDeliveryOptions(container, { session, storeContext: plnFlatRate }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })

      const carriers = makeContainer({ carrierRates: { inpost: [rate()] } })
      const options = await computeDeliveryOptions(carriers.container, { session, storeContext: plnFlatRate })
      expect(options).toEqual([expect.objectContaining({ deliveryMethodCode: 'inpost:locker', taxRate: null })])
    })

    it('answers 422 when the link is missing or deleted and no carrier answers', async () => {
      mockFindOneWithDecryption.mockResolvedValue(null)
      const { container } = makeContainer({ enabledIntegrations: [] })

      await expect(computeDeliveryOptions(container, { session: linkSession(), storeContext: plnFlatRate }))
        .rejects.toMatchObject({ status: 422, body: { code: 'delivery_unavailable' } })
    })
  })

  describe('resolveDeliveryOptionLabel', () => {
    const translate = (key: string) => `t(${key})`

    it('translates the flat-rate key and keeps carrier and merchant labels as they are', () => {
      expect(resolveDeliveryOptionLabel({ label: CHECKOUT_FLAT_RATE_LABEL_KEY, labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY }, translate))
        .toBe(`t(${CHECKOUT_FLAT_RATE_LABEL_KEY})`)
      expect(resolveDeliveryOptionLabel({ label: 'Paczkomat', labelKey: null }, translate)).toBe('Paczkomat')
      expect(resolveDeliveryOptionLabel({ label: 'Kurier DPD', labelKey: CHECKOUT_FLAT_RATE_LABEL_KEY }, translate)).toBe('Kurier DPD')
    })
  })
})
