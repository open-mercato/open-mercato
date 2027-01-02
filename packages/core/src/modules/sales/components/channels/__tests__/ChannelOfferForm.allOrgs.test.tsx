/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { ChannelOfferForm, type OfferFormValues } from '../ChannelOfferForm'

type CapturedCrudFormProps = {
  isLoading?: boolean
  initialValues?: OfferFormValues
  onSubmit: (values: OfferFormValues) => Promise<void>
}

const mockCrudForm = jest.fn<void, [CapturedCrudFormProps]>()
const mockCreateCrud = jest.fn()
const mockUpdateCrud = jest.fn()
const mockDeleteCrud = jest.fn()
const mockReadApiResultOrThrow = jest.fn()
const mockApiCall = jest.fn()
const mockFlash = jest.fn()
const mockPush = jest.fn()

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedCrudFormProps) => {
    mockCrudForm(props)
    return <div data-testid="crud-form" />
  },
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  createCrud: (...args: unknown[]) => mockCreateCrud(...args),
  updateCrud: (...args: unknown[]) => mockUpdateCrud(...args),
  deleteCrud: (...args: unknown[]) => mockDeleteCrud(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  withScopedApiRequestHeaders: (_header: unknown, callback: (() => unknown) | undefined) => callback?.(),
}))

jest.mock('@open-mercato/ui/backend/utils/optimisticLock', () => ({
  buildOptimisticLockHeader: () => ({}),
  extractOptimisticLockConflict: () => null,
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: () => false,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: (...args: unknown[]) => mockFlash(...args),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate }
})

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}))

const CHANNEL_ID = '11111111-1111-4111-8111-111111111111'
const OFFER_ID = '22222222-2222-4222-8222-222222222222'
const OFFER_ID_2 = '22222222-2222-4222-8222-222222222223'
const PRODUCT_ID = '33333333-3333-4333-8333-333333333333'
const MEDIA_A = '44444444-4444-4444-8444-444444444444'
const MEDIA_B = '55555555-5555-4555-8555-555555555555'
const ORG_A = '66666666-6666-4666-8666-666666666665'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const ORG_SPOOF = '77777777-7777-4777-8777-777777777777'
const PRICE_ID = '88888888-8888-4888-8888-888888888888'
const PRICE_KIND_EXISTING = '99999999-9999-4999-8999-999999999999'
const PRICE_KIND_NEW = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function latestFormProps(): CapturedCrudFormProps {
  const props = mockCrudForm.mock.calls.at(-1)?.[0]
  if (!props) throw new Error('CrudForm was not rendered')
  return props
}

describe('ChannelOfferForm edit scope persistence (#14718)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCreateCrud.mockResolvedValue({ ok: true, result: { id: 'new-record-id' } })
    mockUpdateCrud.mockResolvedValue({ ok: true, result: { ok: true } })
    mockDeleteCrud.mockResolvedValue({ ok: true })
    mockApiCall.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/catalog/product-media')) {
        return {
          ok: true,
          result: {
            items: [
              { id: MEDIA_A, fileName: 'first.png' },
              { id: MEDIA_B, fileName: 'second.png' },
            ],
          },
        }
      }
      return { ok: true, result: { items: [] } }
    })
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/catalog/offers?id=')) {
        return {
          items: [
            {
              id: OFFER_ID,
              channelId: CHANNEL_ID,
              productId: PRODUCT_ID,
              organizationId: ORG_B,
              title: 'Org B Offer',
              description: 'Existing description',
              defaultMediaId: MEDIA_A,
              isActive: true,
              updatedAt: '2026-12-28T10:00:00.000Z',
            },
          ],
        }
      }
      if (url.startsWith('/api/catalog/prices?offerId=')) {
        return {
          items: [
            {
              id: PRICE_ID,
              priceKindId: PRICE_KIND_EXISTING,
              priceKindCode: 'regular',
              currencyCode: 'USD',
              displayMode: 'excluding-tax',
              unitPriceNet: '49.99',
              updatedAt: '2026-12-28T10:00:00.000Z',
            },
          ],
        }
      }
      if (url.startsWith('/api/catalog/products?')) {
        return {
          items: [
            {
              id: PRODUCT_ID,
              title: 'Sample Product',
              sku: 'SKU-1',
              defaultMediaId: MEDIA_A,
              defaultMediaUrl: '/api/attachments/image/' + MEDIA_A,
            },
          ],
        }
      }
      return { items: [] }
    })
  })

  it('sends the persisted offer organizationId on offer and price-override saves and ignores draft overrides', async () => {
    render(<ChannelOfferForm mode="edit" channelId={CHANNEL_ID} offerId={OFFER_ID} />)

    await waitFor(() => {
      const latest = latestFormProps()
      expect(latest.isLoading).toBe(false)
      expect(latest.initialValues?.defaultMediaId).toBe(MEDIA_A)
    })

    const latestProps = latestFormProps()
    await act(async () => {
      await latestProps.onSubmit({
        ...latestProps.initialValues!,
        id: '00000000-0000-4000-8000-000000000000',
        organizationId: ORG_SPOOF,
        defaultMediaId: MEDIA_B,
        priceOverrides: [
          ...latestProps.initialValues!.priceOverrides,
          {
            tempId: 'draft-new',
            priceKindId: PRICE_KIND_NEW,
            currencyCode: 'USD',
            displayMode: 'excluding-tax',
            amount: '39.50',
          },
        ],
      })
    })

    expect(mockUpdateCrud).toHaveBeenCalledWith(
      'catalog/offers',
      expect.objectContaining({
        id: OFFER_ID,
        organizationId: ORG_B,
        channelId: CHANNEL_ID,
        productId: PRODUCT_ID,
        defaultMediaId: MEDIA_B,
      }),
      expect.any(Object),
    )
    expect(mockUpdateCrud).toHaveBeenCalledWith(
      'catalog/prices',
      expect.objectContaining({
        id: PRICE_ID,
        organizationId: ORG_B,
        offerId: OFFER_ID,
        productId: PRODUCT_ID,
        channelId: CHANNEL_ID,
        priceKindId: PRICE_KIND_EXISTING,
      }),
    )
    expect(mockCreateCrud).toHaveBeenCalledWith(
      'catalog/prices',
      expect.objectContaining({
        organizationId: ORG_B,
        offerId: OFFER_ID,
        productId: PRODUCT_ID,
        channelId: CHANNEL_ID,
        priceKindId: PRICE_KIND_NEW,
      }),
    )
    expect(mockFlash).toHaveBeenCalledWith('Offer saved.', 'success')
    expect(mockPush).toHaveBeenCalledWith(`/backend/sales/channels/${CHANNEL_ID}/edit?tab=offers`)
  })

  it('reads snake_case organization_id and omits organizationId when absent or in create mode', async () => {
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/catalog/offers?id=')) {
        return {
          items: [
            {
              id: OFFER_ID,
              channelId: CHANNEL_ID,
              productId: PRODUCT_ID,
              organization_id: ORG_A,
              title: 'Snake Org Offer',
              isActive: true,
              updatedAt: '2026-12-28T10:00:00.000Z',
            },
          ],
        }
      }
      return { items: [] }
    })

    const { rerender } = render(<ChannelOfferForm mode="edit" channelId={CHANNEL_ID} offerId={OFFER_ID} />)
    await waitFor(() => expect(latestFormProps().isLoading).toBe(false))

    await act(async () => {
      await latestFormProps().onSubmit({
        ...latestFormProps().initialValues!,
        title: 'Updated Snake Org Offer',
      })
    })
    expect(mockUpdateCrud).toHaveBeenCalledWith(
      'catalog/offers',
      expect.objectContaining({ id: OFFER_ID, organizationId: ORG_A }),
      expect.any(Object),
    )

    mockCreateCrud.mockClear()
    rerender(<ChannelOfferForm mode="create" channelId={CHANNEL_ID} />)
    await act(async () => {
      await latestFormProps().onSubmit({
        channelId: CHANNEL_ID,
        productId: PRODUCT_ID,
        title: 'Created Offer',
        description: '',
        isActive: true,
        priceOverrides: [
          {
            tempId: 'draft-create',
            priceKindId: PRICE_KIND_NEW,
            currencyCode: 'USD',
            displayMode: 'excluding-tax',
            amount: '15.00',
          },
        ],
      })
    })

    const createOfferPayload = mockCreateCrud.mock.calls.find(([resource]) => resource === 'catalog/offers')?.[1] as Record<string, unknown>
    expect(createOfferPayload).not.toHaveProperty('organizationId')
    const createPricePayload = mockCreateCrud.mock.calls.find(([resource]) => resource === 'catalog/prices')?.[1] as Record<string, unknown>
    expect(createPricePayload).not.toHaveProperty('organizationId')
  })

  it('ignores stale out-of-order offer loads when offerId changes', async () => {
    let resolveFirstOffer: ((value: unknown) => void) | null = null
    mockReadApiResultOrThrow.mockImplementation(async (url: string) => {
      if (url.startsWith(`/api/catalog/offers?id=${encodeURIComponent(OFFER_ID)}`)) {
        return new Promise((resolve) => {
          resolveFirstOffer = resolve
        })
      }
      if (url.startsWith(`/api/catalog/offers?id=${encodeURIComponent(OFFER_ID_2)}`)) {
        return {
          items: [
            {
              id: OFFER_ID_2,
              channelId: CHANNEL_ID,
              productId: PRODUCT_ID,
              organizationId: ORG_B,
              title: 'Second Offer',
              isActive: true,
              updatedAt: '2026-12-28T11:00:00.000Z',
            },
          ],
        }
      }
      return { items: [] }
    })

    const { rerender } = render(<ChannelOfferForm mode="edit" channelId={CHANNEL_ID} offerId={OFFER_ID} />)
    await waitFor(() => expect(resolveFirstOffer).not.toBeNull())

    rerender(<ChannelOfferForm mode="edit" channelId={CHANNEL_ID} offerId={OFFER_ID_2} />)
    await waitFor(() => expect(latestFormProps().initialValues?.title).toBe('Second Offer'))

    // Now let the stale first offer load settle after offerId already switched.
    await act(async () => {
      resolveFirstOffer?.({
        items: [
          {
            id: OFFER_ID,
            channelId: CHANNEL_ID,
            productId: PRODUCT_ID,
            organizationId: ORG_A,
            title: 'Stale First Offer',
            isActive: true,
            updatedAt: '2026-12-28T09:00:00.000Z',
          },
        ],
      })
      await Promise.resolve()
    })

    await act(async () => {
      await latestFormProps().onSubmit({
        ...latestFormProps().initialValues!,
        title: 'Saved Second Offer',
      })
    })

    expect(mockUpdateCrud).toHaveBeenCalledWith(
      'catalog/offers',
      expect.objectContaining({
        id: OFFER_ID_2,
        organizationId: ORG_B,
        title: 'Saved Second Offer',
      }),
      expect.any(Object),
    )
  })
})
