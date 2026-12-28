/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const mockApiCall = jest.fn()
const mockReadApiResultOrThrow = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
  readApiResultOrThrow: (...args: unknown[]) => mockReadApiResultOrThrow(...args),
}))

const translate = (key: string, fallback?: string) => fallback ?? key

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => translate,
  useLocale: () => 'en',
}))

jest.mock('@open-mercato/core/modules/catalog/components/products/ProductMediaManager', () => ({
  CatalogMediaManager: () => null,
}))

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryEntrySelect: () => null,
}))

jest.mock('../ServiceWorkRequirements', () => ({
  ServiceWorkRequirements: () => null,
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({
    fields,
    initialValues,
    onSubmit,
    readOnly,
  }: {
    fields: Array<{
      id: string
      label: string
      type: string
      component?: (props: {
        id: string
        value: unknown
        values: Record<string, unknown>
        setValue: (value: unknown) => void
        setFormValue: (id: string, value: unknown) => void
        disabled?: boolean
      }) => React.ReactNode
    }>
    initialValues: Record<string, unknown>
    onSubmit: (values: Record<string, unknown>) => Promise<void>
    readOnly?: boolean
  }) => {
    const [values, setValues] = React.useState<Record<string, unknown>>(initialValues)
    const categoryField = fields.find((field) => field.id === 'categoryId')
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void onSubmit(values)
        }}
      >
        {categoryField?.component?.({
          id: 'categoryId',
          value: values.categoryId,
          values,
          setValue: (next) => setValues((prev) => ({ ...prev, categoryId: next })),
          setFormValue: (id, next) => setValues((prev) => ({ ...prev, [id]: next })),
          disabled: Boolean(readOnly),
        })}
        <button type="submit">Save</button>
      </form>
    )
  },
}))

import { buildServicePayload, createServiceInitialValues, ServiceForm } from '../ServiceForm'

const CATEGORY_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_CATEGORY_ID = '33333333-3333-4333-8333-333333333333'

describe('ServiceForm category permission handling', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('shows the real category name and never fetches categories in read-only mode without catalog.categories.view', async () => {
    render(
      <ServiceForm
        title="Edit service"
        submitLabel="Save"
        initialValues={createServiceInitialValues({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Solar Audit',
          categoryId: CATEGORY_ID,
          categoryName: 'Services',
        })}
        onSubmit={jest.fn()}
        readOnly
        canViewCategories={false}
      />,
    )

    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select).toBeDisabled()
    expect(select.value).toBe(CATEGORY_ID)
    expect(select.selectedOptions[0]?.textContent).toBe('Services')
    expect(screen.queryByText(/requires the catalog\.categories\.view permission/)).not.toBeInTheDocument()
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('falls back to the category id when categoryName is absent so the real value is never masked as No category', () => {
    render(
      <ServiceForm
        title="Edit service"
        submitLabel="Save"
        initialValues={createServiceInitialValues({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Solar Audit',
          categoryId: CATEGORY_ID,
          categoryName: null,
        })}
        onSubmit={jest.fn()}
        readOnly
        canViewCategories={false}
      />,
    )

    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select.value).toBe(CATEGORY_ID)
    expect(select.selectedOptions[0]?.textContent).toBe(CATEGORY_ID)
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('lets a manager without catalog.categories.view preserve, clear, and re-select the existing category with accurate keep-or-clear hint', async () => {
    const onSubmit = jest.fn(async (values) => {
      buildServicePayload(values, translate, { initialCategoryId: CATEGORY_ID })
    })
    render(
      <ServiceForm
        title="Edit service"
        submitLabel="Save"
        initialValues={createServiceInitialValues({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Solar Audit',
          categoryId: CATEGORY_ID,
          categoryName: 'Services',
        })}
        onSubmit={onSubmit}
        canViewCategories={false}
      />,
    )

    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select).toBeEnabled()
    expect(select.value).toBe(CATEGORY_ID)
    expect(screen.getByText(
      'You can keep or clear the current category. Choosing a different category requires the catalog.categories.view permission.',
    )).toBeInTheDocument()
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const preservedPayload = buildServicePayload(onSubmit.mock.calls[0][0], translate, { initialCategoryId: CATEGORY_ID })
    expect(preservedPayload).not.toHaveProperty('categoryId')
    expect(preservedPayload).not.toHaveProperty('categoryName')

    fireEvent.change(select, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2))
    expect(buildServicePayload(onSubmit.mock.calls[1][0], translate, { initialCategoryId: CATEGORY_ID }).categoryId).toBeNull()

    fireEvent.change(select, { target: { value: CATEGORY_ID } })
    expect(select.value).toBe(CATEGORY_ID)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3))
    expect(buildServicePayload(onSubmit.mock.calls[2][0], translate, { initialCategoryId: CATEGORY_ID })).not.toHaveProperty('categoryId')
  })

  it('omits unchanged categoryId on edit to preserve archived references, and includes explicit changes or null clears', () => {
    const unchanged = buildServicePayload(
      createServiceInitialValues({ id: '11111111-1111-4111-8111-111111111111', title: 'Updated', categoryId: CATEGORY_ID, categoryName: '' }),
      translate,
      { initialCategoryId: CATEGORY_ID },
    )
    expect(unchanged).not.toHaveProperty('categoryId')

    const cleared = buildServicePayload(
      createServiceInitialValues({ id: '11111111-1111-4111-8111-111111111111', title: 'Updated', categoryId: '' }),
      translate,
      { initialCategoryId: CATEGORY_ID },
    )
    expect(cleared).toHaveProperty('categoryId', null)

    const reassigned = buildServicePayload(
      createServiceInitialValues({ id: '11111111-1111-4111-8111-111111111111', title: 'Updated', categoryId: OTHER_CATEGORY_ID }),
      translate,
      { initialCategoryId: CATEGORY_ID },
    )
    expect(reassigned).toHaveProperty('categoryId', OTHER_CATEGORY_ID)
  })

  it('self-checks catalog.categories.view when prop is omitted and suppresses category fetch on create without permission', async () => {
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: { ok: false, granted: [] },
    })

    render(
      <ServiceForm
        title="Create service"
        submitLabel="Create"
        initialValues={createServiceInitialValues({ title: 'New Service' })}
        onSubmit={jest.fn()}
      />,
    )

    await waitFor(() => expect(mockApiCall).toHaveBeenCalledWith(
      '/api/auth/feature-check',
      expect.objectContaining({
        body: JSON.stringify({ features: ['catalog.categories.view'] }),
      }),
    ))
    await waitFor(() => {
      expect(screen.getByText('Assigning a category requires the catalog.categories.view permission.')).toBeInTheDocument()
    })
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select).toBeDisabled()
    expect(select.value).toBe('')
    expect(screen.queryByText('Failed to load categories')).not.toBeInTheDocument()
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('fails closed without fetching categories if the self feature-check rejects', async () => {
    mockApiCall.mockRejectedValue(new Error('network error'))

    render(
      <ServiceForm
        title="Create service"
        submitLabel="Create"
        initialValues={createServiceInitialValues({ title: 'New Service' })}
        onSubmit={jest.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Assigning a category requires the catalog.categories.view permission.')).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('fails closed when the self feature-check returns ok: false even if granted is populated', async () => {
    mockApiCall.mockResolvedValue({
      ok: false,
      status: 500,
      result: { ok: false, granted: ['catalog.categories.view'] },
    })

    render(
      <ServiceForm
        title="Create service"
        submitLabel="Create"
        initialValues={createServiceInitialValues({ title: 'New Service' })}
        onSubmit={jest.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('Assigning a category requires the catalog.categories.view permission.')).toBeInTheDocument()
    })
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
  })

  it('does not fetch categories while parent permission check is still loading (canViewCategories=null)', () => {
    render(
      <ServiceForm
        title="Edit service"
        submitLabel="Save"
        initialValues={createServiceInitialValues({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Solar Audit',
          categoryId: CATEGORY_ID,
          categoryName: 'Services',
        })}
        onSubmit={jest.fn()}
        canViewCategories={null}
      />,
    )

    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select).toBeDisabled()
    expect(select.value).toBe(CATEGORY_ID)
    expect(select.selectedOptions[0]?.textContent).toBe('Services')
    expect(mockReadApiResultOrThrow).not.toHaveBeenCalled()
    expect(mockApiCall).not.toHaveBeenCalled()
  })

  it('fetches and selects from the category tree when canViewCategories is true', async () => {
    mockReadApiResultOrThrow.mockResolvedValue({
      items: [
        { id: CATEGORY_ID, name: 'Services', isActive: true, children: [] },
        { id: OTHER_CATEGORY_ID, name: 'Consulting', isActive: true, children: [] },
      ],
    })

    render(
      <ServiceForm
        title="Edit service"
        submitLabel="Save"
        initialValues={createServiceInitialValues({
          id: '11111111-1111-4111-8111-111111111111',
          title: 'Solar Audit',
          categoryId: CATEGORY_ID,
          categoryName: 'Services',
        })}
        onSubmit={jest.fn()}
        canViewCategories
      />,
    )

    await waitFor(() => expect(screen.getByText('Consulting')).toBeInTheDocument())
    expect(mockReadApiResultOrThrow).toHaveBeenCalledWith(
      '/api/catalog/categories?view=tree',
      undefined,
      expect.objectContaining({ allowNullResult: true }),
    )
    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(select).toBeEnabled()
    expect(select.value).toBe(CATEGORY_ID)
    fireEvent.change(select, { target: { value: OTHER_CATEGORY_ID } })
    expect(select.value).toBe(OTHER_CATEGORY_ID)
  })
})
