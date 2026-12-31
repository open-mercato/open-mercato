import handler from '../inbound-process'

const mockProcessInbound = jest.fn()
const mockGetWebhookSource = jest.fn()

jest.mock('../../lib/adapter-registry', () => ({
  getWebhookEndpointAdapter: jest.fn((key: string) => {
    if (key === 'test-provider') return { processInbound: mockProcessInbound }
    return null
  }),
}))

jest.mock('../../lib/inbound-registry', () => ({
  getWebhookSource: (...args: unknown[]) => mockGetWebhookSource(...args),
}))

describe('webhooks inbound-process subscriber', () => {
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('calls adapter.processInbound with payload fields', async () => {
    mockProcessInbound.mockResolvedValue(undefined)

    await handler({
      providerKey: 'test-provider',
      eventType: 'shipment.update',
      payload: { trackingNumber: 'ABC123' },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(mockProcessInbound).toHaveBeenCalledWith({
      providerKey: 'test-provider',
      eventType: 'shipment.update',
      payload: { trackingNumber: 'ABC123' },
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
  })

  it('re-throws when adapter.processInbound fails, so the queue can retry', async () => {
    const cause = new Error('Downstream failure')
    mockProcessInbound.mockRejectedValue(cause)

    await expect(
      handler({
        providerKey: 'test-provider',
        eventType: 'shipment.update',
        payload: { trackingNumber: 'ABC123' },
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    ).rejects.toThrow('Downstream failure')
  })

  it('throws when the adapter is not registered', async () => {
    await expect(
      handler({
        providerKey: 'unknown-provider',
        eventType: 'shipment.update',
        payload: { foo: 'bar' },
      }),
    ).rejects.toThrow('"unknown-provider" is not registered')
  })

  it('returns early when required payload fields are missing', async () => {
    await expect(handler({ tenantId: 'tenant-1' })).resolves.toBeUndefined()
    expect(mockProcessInbound).not.toHaveBeenCalled()
  })

  it('returns early without throwing when handled by a WebhookSourceConfig via sourceKey (WHK-03)', async () => {
    await expect(
      handler({
        providerKey: 'stripe',
        sourceKey: 'stripe',
        eventType: 'payment_intent.succeeded',
        ingestionId: 'ing-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      }),
    ).resolves.toBeUndefined()
    expect(mockProcessInbound).not.toHaveBeenCalled()
  })

  it('returns early without throwing when providerKey matches a registered webhook source without a legacy adapter (WHK-03)', async () => {
    mockGetWebhookSource.mockReturnValueOnce({ key: 'stripe' })

    await expect(
      handler({
        providerKey: 'stripe',
        eventType: 'payment_intent.succeeded',
        payload: { id: 'evt_1' },
      }),
    ).resolves.toBeUndefined()
    expect(mockProcessInbound).not.toHaveBeenCalled()
  })
})
