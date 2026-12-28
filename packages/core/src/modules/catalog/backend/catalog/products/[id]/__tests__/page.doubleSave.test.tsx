/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud, updateCrud } from '@open-mercato/ui/backend/utils/crud'
import { BASE_INITIAL_VALUES } from '@open-mercato/core/modules/catalog/components/products/productForm'
import EditCatalogProductPage from '../page'
import { offerChangesHeader, offerChangesProtocol } from '@open-mercato/core/modules/catalog/lib/offerChangesProtocol'

let latestCrudFormProps: Record<string, unknown> | null = null

const mockTranslate = (_key: string, fallback?: string) => fallback ?? _key

jest.mock('@open-mercato/core/modules/catalog/components/useCatalogCommercialLookups', () => ({
  useCatalogCommercialLookups: () => ({ loading: false, error: null }),
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: Record<string, unknown>) => {
    latestCrudFormProps = props
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

// The page reads `useLocale` as well as `useT`; this mock replaces the whole
// module, so omitting either one renders the page as `undefined is not a
// function` rather than exercising it.
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => mockTranslate,
  useLocale: () => 'en-US',
}))

jest.mock('next/link', () => ({ children }: { children: React.ReactNode }) => <span>{children}</span>)

jest.mock('@open-mercato/ui/backend/messages/SendObjectMessageDialog.tsx', () => ({
  SendObjectMessageDialog: () => null,
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn().mockResolvedValue({ items: [] }),
  withScopedApiRequestHeaders: jest.fn(
    (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  ),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn().mockResolvedValue({ ok: true, result: { ok: true } }),
  createCrud: jest.fn().mockResolvedValue({ ok: true, result: {} }),
  deleteCrud: jest.fn().mockResolvedValue({ ok: true, result: {} }),
}))

const apiCallMock = apiCall as jest.Mock
const updateCrudMock = updateCrud as jest.Mock

describe('EditCatalogProductPage — sequential saves keep the optimistic-lock token fresh (#5985)', () => {
  const productUpdatedAtByCall = ['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', '2026-01-01T00:02:00.000Z']
  let productFetchCount = 0
  let productSaveCount = 0

  beforeEach(() => {
    jest.clearAllMocks()
    latestCrudFormProps = null
    productFetchCount = 0
    productSaveCount = 0

    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('/api/catalog/products?id=')) {
        productFetchCount += 1
        return Promise.resolve({
          ok: true,
          result: {
            items: [
              {
                id: 'prod-1',
                title: 'Mock product',
                updated_at: productUpdatedAtByCall[0],
              },
            ],
          },
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })
    updateCrudMock.mockImplementation(() => {
      productSaveCount += 1
      const updatedAt = productUpdatedAtByCall[Math.min(productSaveCount, productUpdatedAtByCall.length - 1)]
      return Promise.resolve({ ok: true, result: { ok: true, updatedAt } })
    })
  })

  it('refreshes initialValues.updatedAt from each save response so a second consecutive save does not send a stale lock token', async () => {
    render(<EditCatalogProductPage params={{ id: 'prod-1' }} />)

    await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
    expect((latestCrudFormProps?.initialValues as { updatedAt?: string })?.updatedAt).toBe(
      productUpdatedAtByCall[0],
    )
    const fetchesBeforeSave = productFetchCount

    const onSubmit = latestCrudFormProps?.onSubmit as (values: unknown) => Promise<void>

    await act(async () => {
      await onSubmit({ ...BASE_INITIAL_VALUES, title: 'First edit' })
    })
    expect(updateCrudMock).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect((latestCrudFormProps?.initialValues as { updatedAt?: string })?.updatedAt).toBe(
        productUpdatedAtByCall[1],
      ),
    )

    await act(async () => {
      await onSubmit({ ...BASE_INITIAL_VALUES, title: 'Second edit' })
    })
    expect(updateCrudMock).toHaveBeenCalledTimes(2)
    await waitFor(() =>
      expect((latestCrudFormProps?.initialValues as { updatedAt?: string })?.updatedAt).toBe(
        productUpdatedAtByCall[2],
      ),
    )
    expect(productFetchCount).toBe(fetchesBeforeSave)
  })
  it('sends one versioned product write per save and adopts the returned offer values and versions', async () => {
    const first = {
      id: '00000000-0000-4000-8000-000000000001',
      channelId: '00000000-0000-4000-8000-000000000002',
      title: 'Initial offer',
      description: null,
      defaultMediaId: null,
      defaultMediaUrl: null,
      metadata: null,
      isActive: true,
      updatedAt: productUpdatedAtByCall[0],
    }
    const removed = {
      ...first, id: '00000000-0000-4000-8000-000000000003', channelId: '00000000-0000-4000-8000-000000000004',
    }
    apiCallMock.mockImplementation(async (url: string) => {
      if (!url.includes('/api/catalog/products?id=')) return { ok: true, result: { items: [] } }
      return { ok: true, result: { items: [{
        id: 'prod-1',
        title: 'Mock product',
        updated_at: productUpdatedAtByCall[0],
        offers: [first, removed],
        offerChangesProtocol,
      }] } }
    })
    updateCrudMock.mockImplementation(async () => {
      productSaveCount += 1
      const updatedAt = productUpdatedAtByCall[productSaveCount]
      return { ok: true, result: {
        offerChangesProtocol,
        updatedAt,
        offers: [{ ...first, title: 'Authoritative offer', updatedAt }],
      } }
    })
    render(<React.StrictMode><EditCatalogProductPage params={{ id: 'prod-1' }} /></React.StrictMode>)
    await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
    const submit = () => (latestCrudFormProps?.onSubmit as (values: unknown) => Promise<void>)({
      ...BASE_INITIAL_VALUES, title: 'Edited product', channelIds: [first.channelId],
    })
    await act(submit)
    expect(updateCrudMock).toHaveBeenNthCalledWith(1, 'catalog/products', expect.objectContaining({
      offerChanges: {
        upserts: [expect.objectContaining({ id: first.id, updatedAt: first.updatedAt })],
        deletes: [{ id: removed.id, updatedAt: removed.updatedAt }],
      },
    }), { headers: { [offerChangesHeader]: offerChangesProtocol } })
    expect(updateCrudMock.mock.calls[0][1]).not.toHaveProperty('offers')
    await act(submit)
    expect(updateCrudMock).toHaveBeenNthCalledWith(2, 'catalog/products', expect.objectContaining({
      offerChanges: {
        upserts: [expect.objectContaining({ id: first.id, title: 'Authoritative offer', updatedAt: productUpdatedAtByCall[1] })],
        deletes: [],
      },
    }), { headers: { [offerChangesHeader]: offerChangesProtocol } })
    expect(updateCrudMock).toHaveBeenCalledTimes(2)
    expect(deleteCrud).not.toHaveBeenCalled()
  })

})

describe('EditCatalogProductPage — a successful save keeps the just-edited field visible (#6170)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    latestCrudFormProps = null

    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('/api/catalog/products?id=')) {
        return Promise.resolve({
          ok: true,
          result: {
            items: [
              {
                id: 'prod-1',
                title: 'Mock product',
                updated_at: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })
  })

  it('does not revert the submitted field back to its stale pre-edit value after save', async () => {
    render(<EditCatalogProductPage params={{ id: 'prod-1' }} />)

    await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
    expect((latestCrudFormProps?.initialValues as { title?: string })?.title).toBe('Mock product')

    const onSubmit = latestCrudFormProps?.onSubmit as (values: unknown) => Promise<void>

    await act(async () => {
      await onSubmit({ ...BASE_INITIAL_VALUES, title: 'Renamed product' })
    })

    // Before the fix, initialValues only had `updatedAt` refreshed — title stayed
    // at the stale pre-edit snapshot ('Mock product'), which made CrudForm's
    // initialValues-resync effect revert the visibly-saved title back to it.
    await waitFor(() =>
      expect((latestCrudFormProps?.initialValues as { title?: string })?.title).toBe(
        'Renamed product',
      ),
    )
  })
})
