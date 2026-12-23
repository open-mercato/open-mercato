/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, waitFor } from '@testing-library/react'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import EditCatalogProductPage from '../page'

type GroupComponentProps = {
  values: Record<string, unknown>
  setValue: (id: string, value: unknown) => void
  errors: Record<string, string>
}
type CrudFormGroup = { id: string; component?: (props: GroupComponentProps) => React.ReactNode }

let latestCrudFormProps: Record<string, unknown> | null = null
let latestShowPricesColumn: boolean | undefined
let latestAllowVariantActions: boolean | undefined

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

jest.mock('@open-mercato/core/modules/catalog/components/products/ProductVariantsDataTable', () => ({
  ProductVariantsDataTable: (props: { showPricesColumn?: boolean; allowVariantActions: boolean }) => {
    latestShowPricesColumn = props.showPricesColumn
    latestAllowVariantActions = props.allowVariantActions
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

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
  readApiResultOrThrow: jest.fn(),
  withScopedApiRequestHeaders: jest.fn(
    (_headers: Record<string, string>, run: () => Promise<unknown>) => run(),
  ),
}))

const apiCallMock = apiCall as jest.Mock
const readApiResultOrThrowMock = readApiResultOrThrow as jest.Mock

function priceCalls(): number {
  return apiCallMock.mock.calls.filter(
    (call) => typeof call[0] === 'string' && call[0].includes('/api/catalog/prices'),
  ).length
}

async function renderVariantsSection() {
  const view = render(<EditCatalogProductPage params={{ id: 'prod-1' }} />)
  await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
  const groups = latestCrudFormProps?.groups as CrudFormGroup[]
  const variantsGroup = groups.find((group) => group.id === 'variants')
  expect(variantsGroup?.component).toBeDefined()
  view.rerender(
    <>
      {variantsGroup!.component!({ values: {}, setValue: jest.fn(), errors: {} })}
    </>,
  )
}

describe('EditCatalogProductPage — catalog.pricing.view gating', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    latestCrudFormProps = null
    latestShowPricesColumn = undefined
    latestAllowVariantActions = undefined

    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('/api/catalog/products?id=')) {
        return Promise.resolve({
          ok: true,
          result: { items: [{ id: 'prod-1', title: 'Mock product', updated_at: '2026-01-01T00:00:00.000Z' }] },
        })
      }
      if (url.includes('/api/catalog/variants')) {
        return Promise.resolve({
          ok: true,
          result: { items: [{ id: 'var-1', name: 'V1', sku: 'V1' }] },
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })
  })

  it('skips /api/catalog/prices and hides the prices column when catalog.pricing.view is absent', async () => {
    readApiResultOrThrowMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/auth/feature-check'
          ? { ok: false, granted: ['catalog.variants.manage'] }
          : { items: [] },
      ),
    )

    await renderVariantsSection()

    expect(priceCalls()).toBe(0)
    expect(latestShowPricesColumn).toBe(false)
    expect(latestAllowVariantActions).toBe(true)
  })

  it('fetches /api/catalog/prices and shows the prices column when catalog.pricing.view is granted', async () => {
    readApiResultOrThrowMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/auth/feature-check'
          ? { ok: true, granted: ['catalog.variants.manage', 'catalog.pricing.view'] }
          : { items: [] },
      ),
    )

    await renderVariantsSection()

    expect(priceCalls()).toBe(1)
    expect(latestShowPricesColumn).toBe(true)
    expect(latestAllowVariantActions).toBe(true)
  })

  it('does not treat partial granted list with ok=true as granting catalog.pricing.view', async () => {
    readApiResultOrThrowMock.mockImplementation((url: string) =>
      Promise.resolve(
        url === '/api/auth/feature-check'
          ? { ok: true, granted: ['catalog.variants.manage'] }
          : { items: [] },
      ),
    )

    await renderVariantsSection()

    expect(priceCalls()).toBe(0)
    expect(latestShowPricesColumn).toBe(false)
  })
})
