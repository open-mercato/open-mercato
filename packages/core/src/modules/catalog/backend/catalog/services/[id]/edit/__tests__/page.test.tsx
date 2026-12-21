/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'

const mockApiCall = jest.fn()
const capturedFormProps: Array<Record<string, unknown>> = []

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  ErrorMessage: ({ label }: { label: string }) => <div>{label}</div>,
  RecordNotFoundState: ({ label }: { label: string }) => <div>{label}</div>,
}))

const translate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
}))

jest.mock('../../../../../../components/services/ServiceForm', () => {
  const actual = jest.requireActual('../../../../../../components/services/ServiceForm')
  return {
    ...actual,
    ServiceForm: (props: Record<string, unknown>) => {
      capturedFormProps.push(props)
      return <div data-testid="service-form" data-read-only={String(props.readOnly)} />
    },
  }
})

jest.mock('../../../../../../components/services/ServiceWorkRequirements', () => ({
  ServiceWorkRequirements: () => null,
}))

import EditCatalogServicePage from '../page'

const SERVICE_ID = '11111111-1111-4111-8111-111111111111'
const CATEGORY_ID = '22222222-2222-4222-8222-222222222222'

function mockResponses(granted: string[], recordOverrides: Record<string, unknown> = {}) {
  mockApiCall.mockImplementation(async (url: string) => {
    if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { ok: false, granted } }
    return {
      ok: true,
      status: 200,
      result: {
        items: [{
          id: SERVICE_ID,
          title: 'Workshop',
          updated_at: '2026-11-06T00:00:00.000Z',
          ...recordOverrides,
        }],
      },
    }
  })
}

const lastFormProps = () => capturedFormProps[capturedFormProps.length - 1]

describe('catalog service edit page access', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedFormProps.length = 0
  })

  it('renders the form read-only without delete and without category fetch permission for a view-only user', async () => {
    mockResponses(['catalog.services.view'], {
      category_id: CATEGORY_ID,
      category: { id: CATEGORY_ID, name: 'Services', slug: 'services' },
    })

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/auth/feature-check',
      expect.objectContaining({
        body: JSON.stringify({ features: ['catalog.services.manage', 'catalog.categories.view'] }),
      }),
    ))
    await waitFor(() => expect(lastFormProps()?.canViewCategories).toBe(false))
    await waitFor(() => expect((lastFormProps()?.initialValues as Record<string, unknown>)?.categoryName).toBe('Services'))
    expect(lastFormProps().readOnly).toBe(true)
    expect(lastFormProps().onDelete).toBeUndefined()
    expect((lastFormProps().initialValues as Record<string, unknown>).categoryId).toBe(CATEGORY_ID)
  })

  it('keeps manage access with canViewCategories false when catalog.categories.view is not granted', async () => {
    mockResponses(['catalog.services.view', 'catalog.services.manage'], {
      category: { id: CATEGORY_ID, name: 'Consulting', slug: 'consulting' },
    })

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(lastFormProps()?.readOnly).toBe(false))
    expect(lastFormProps().canViewCategories).toBe(false)
    expect((lastFormProps().initialValues as Record<string, unknown>).categoryId).toBe(CATEGORY_ID)
    expect((lastFormProps().initialValues as Record<string, unknown>).categoryName).toBe('Consulting')
    expect(typeof lastFormProps().onDelete).toBe('function')
  })

  it('enables category loading when catalog.categories.view is explicitly granted', async () => {
    mockResponses(['catalog.services.manage', 'catalog.categories.view'])

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(lastFormProps()?.canViewCategories).toBe(true))
    expect(lastFormProps().readOnly).toBe(false)
  })

  it('makes the form editable and allows categories once a wildcard grant covers both features', async () => {
    mockResponses(['catalog.*'])

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(lastFormProps()?.readOnly).toBe(false))
    expect(lastFormProps().canViewCategories).toBe(true)
    expect(typeof lastFormProps().onDelete).toBe('function')
  })

  it('fails closed for manage and category permissions when feature-check rejects', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/feature-check') throw new Error('network error')
      return { ok: true, status: 200, result: { items: [{ id: SERVICE_ID, title: 'Workshop', updated_at: '2026-11-06T00:00:00.000Z' }] } }
    })

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(lastFormProps()?.canViewCategories).toBe(false))
    expect(lastFormProps().readOnly).toBe(true)
    expect(lastFormProps().onDelete).toBeUndefined()
  })

  it('fails closed when feature-check returns ok: false even if granted is populated', async () => {
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/feature-check') {
        return {
          ok: false,
          status: 500,
          result: { ok: false, granted: ['catalog.services.manage', 'catalog.categories.view'] },
        }
      }
      return { ok: true, status: 200, result: { items: [{ id: SERVICE_ID, title: 'Workshop', updated_at: '2026-11-06T00:00:00.000Z' }] } }
    })

    render(<EditCatalogServicePage params={{ id: SERVICE_ID }} />)

    await waitFor(() => expect(lastFormProps()?.canViewCategories).toBe(false))
    expect(lastFormProps().readOnly).toBe(true)
    expect(lastFormProps().onDelete).toBeUndefined()
  })
})
