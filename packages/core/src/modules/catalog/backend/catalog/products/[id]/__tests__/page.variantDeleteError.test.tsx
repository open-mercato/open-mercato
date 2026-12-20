/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { deleteCrud } from '@open-mercato/ui/backend/utils/crud'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import EditCatalogProductPage, { resolveVariantDeleteErrorMessage } from '../page'

type GroupComponentProps = {
  values: Record<string, unknown>
  setValue: (id: string, value: unknown) => void
  errors: Record<string, string>
}
type CrudFormGroup = { id: string; component?: (props: GroupComponentProps) => React.ReactNode }
type VariantRow = { id: string; name: string; updatedAt: string }

let latestCrudFormProps: Record<string, unknown> | null = null
let latestOnDeleteVariant: ((variant: VariantRow) => Promise<void>) | null = null
let latestAllowVariantActions = false

const mockTranslate = (key: string, fallback?: string) => fallback ?? key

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
  ProductVariantsDataTable: (props: { onDeleteVariant: (variant: VariantRow) => Promise<void>; allowVariantActions: boolean }) => {
    latestOnDeleteVariant = props.onDeleteVariant
    latestAllowVariantActions = props.allowVariantActions
    return null
  },
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: jest.fn().mockResolvedValue(true), ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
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

jest.mock('@open-mercato/ui/backend/utils/crud', () => ({
  updateCrud: jest.fn(),
  createCrud: jest.fn(),
  deleteCrud: jest.fn(),
}))

const apiCallMock = apiCall as jest.Mock
const readApiResultOrThrowMock = readApiResultOrThrow as jest.Mock
const deleteCrudMock = deleteCrud as jest.Mock
const flashMock = flash as jest.Mock
const surfaceRecordConflictMock = surfaceRecordConflict as jest.Mock

const VARIANT: VariantRow = { id: 'var-1', name: 'Blue', updatedAt: '2026-01-01T00:00:00.000Z' }

async function renderVariantsSectionAndGetDelete() {
  render(<EditCatalogProductPage params={{ id: 'prod-1' }} />)
  await waitFor(() => expect(latestCrudFormProps?.isLoading).toBe(false))
  const groups = latestCrudFormProps?.groups as CrudFormGroup[]
  const variantsGroup = groups.find((group) => group.id === 'variants')
  expect(variantsGroup?.component).toBeDefined()
  render(<>{variantsGroup!.component!({ values: {}, setValue: jest.fn(), errors: {} })}</>)
  await waitFor(() => expect(readApiResultOrThrowMock).toHaveBeenCalledWith(
    '/api/auth/feature-check',
    expect.anything(),
    expect.anything(),
  ))
  await waitFor(() => expect(latestAllowVariantActions).toBe(true))
  expect(latestOnDeleteVariant).not.toBeNull()
  return latestOnDeleteVariant!
}

describe('EditCatalogProductPage — variant list delete error (#12071)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    latestCrudFormProps = null
    latestOnDeleteVariant = null
    latestAllowVariantActions = false
    surfaceRecordConflictMock.mockReturnValue(false)
    apiCallMock.mockImplementation((url: string) => {
      if (url.includes('/api/catalog/products?id=')) {
        return Promise.resolve({
          ok: true,
          result: { items: [{ id: 'prod-1', title: 'Mock product', updated_at: '2026-01-01T00:00:00.000Z' }] },
        })
      }
      return Promise.resolve({ ok: true, result: { items: [] } })
    })
    readApiResultOrThrowMock.mockImplementation((url: string) =>
      Promise.resolve(url === '/api/auth/feature-check' ? { ok: true, granted: ['catalog.variants.manage'] } : { items: [] }),
    )
  })

  it('flashes the server-provided delete error instead of the generic message', async () => {
    const serverMessage = 'Cannot delete this variant while it still has warehouse stock.'
    deleteCrudMock.mockRejectedValue(Object.assign(new Error(serverMessage), { status: 409 }))
    const onDeleteVariant = await renderVariantsSectionAndGetDelete()

    await act(async () => {
      await onDeleteVariant(VARIANT)
    })

    expect(deleteCrudMock).toHaveBeenCalledWith('catalog/variants', 'var-1', expect.anything())
    expect(flashMock).toHaveBeenCalledWith(serverMessage, 'error')
    expect(flashMock).not.toHaveBeenCalledWith('Failed to delete variant.', 'error')
  })

  it('leaves optimistic-lock conflicts to the conflict bar without flashing', async () => {
    surfaceRecordConflictMock.mockReturnValue(true)
    deleteCrudMock.mockRejectedValue(Object.assign(new Error('record_modified'), { status: 409 }))
    const onDeleteVariant = await renderVariantsSectionAndGetDelete()

    await act(async () => {
      await onDeleteVariant(VARIANT)
    })

    expect(flashMock).not.toHaveBeenCalled()
  })
})

describe('resolveVariantDeleteErrorMessage', () => {
  it('returns the error message when present', () => {
    expect(resolveVariantDeleteErrorMessage(new Error('Server says no'), mockTranslate)).toBe('Server says no')
  })

  it('falls back to the localized message for non-Error values or blank messages', () => {
    expect(resolveVariantDeleteErrorMessage({}, mockTranslate)).toBe('Failed to delete variant.')
    expect(resolveVariantDeleteErrorMessage(new Error('  '), mockTranslate)).toBe('Failed to delete variant.')
  })
})
