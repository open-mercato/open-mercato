/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { act, waitFor } from '@testing-library/react'
import type { CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import type { DealTypeField } from '../DealTypeField'

const apiCallMock = jest.fn()
const readApiResultOrThrowMock = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  readApiResultOrThrow: (...args: unknown[]) => readApiResultOrThrowMock(...args),
}))

type CapturedProps = {
  fields: Array<{ id: string; component?: (props: CrudCustomFieldRenderProps) => React.ReactElement }>
  initialValues: Record<string, unknown>
  onSubmit: (values: Record<string, unknown>) => Promise<void>
}

const captured: { props: CapturedProps | null } = { props: null }

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: (props: CapturedProps) => {
    captured.props = props
    return null
  },
}))

import { DealForm, resetDealPipelineMetadataCacheForTests } from '../DealForm'

function getFieldOrganizationId(id: string): string | null | undefined {
  const field = captured.props?.fields.find((entry) => entry.id === id)
  const element = field?.component?.({ id, value: undefined, setValue: () => {} })
  return (element?.props as { organizationId?: string | null } | undefined)?.organizationId
}

describe('DealForm dictionary organization scoping', () => {
  beforeEach(() => {
    resetDealPipelineMetadataCacheForTests()
    captured.props = null
    apiCallMock.mockReset()
    readApiResultOrThrowMock.mockReset()
    readApiResultOrThrowMock.mockResolvedValue({ id: 'currency', entries: [] })
    apiCallMock.mockResolvedValue({ ok: true, result: { items: [] } })
  })

  it("scopes the status dictionary to the deal's own organization in edit mode", async () => {
    renderWithProviders(
      <DealForm
        mode="edit"
        initialValues={{ title: 'Expansion renewal', organizationId: 'org-deal-1' }}
        onSubmit={async () => {}}
        onCancel={() => {}}
      />,
    )

    await waitFor(() => expect(captured.props).not.toBeNull())
    expect(getFieldOrganizationId('status')).toBe('org-deal-1')
    expect(getFieldOrganizationId('dealType')).toBe('org-deal-1')
  })

  it('leaves the status dictionary unscoped when no organization is known (create mode)', async () => {
    renderWithProviders(
      <DealForm
        mode="create"
        initialValues={{ title: 'New deal' }}
        onSubmit={async () => {}}
        onCancel={() => {}}
      />,
    )

    await waitFor(() => expect(captured.props).not.toBeNull())
    expect(getFieldOrganizationId('status')).toBeNull()
    expect(getFieldOrganizationId('dealType')).toBeNull()
  })

  function renderDealTypeForm(mode: 'create' | 'edit', initialValues: { dealType?: string | null } = {}) {
    const onSubmit = jest.fn()
    renderWithProviders(
      <DealForm mode={mode} initialValues={{ title: 'Renewal', ...initialValues }} onSubmit={onSubmit} onCancel={() => {}} />,
    )
    const form = captured.props
    if (!form) throw new Error('[internal] Missing CrudForm')
    return { form, onSubmit }
  }

  it('omits a missing deal type from the embedded values and a title-only edit', async () => {
    const { form, onSubmit } = renderDealTypeForm('edit')
    expect(form.initialValues).not.toHaveProperty('dealType')
    await act(() => form.onSubmit({ ...form.initialValues, title: 'Retitled deal' }))
    expect(onSubmit.mock.calls[0][0].base).not.toHaveProperty('dealType')
  })

  it.each([null, 'none'])('submits an explicit selection of %s on a partial edit', async (token) => {
    const { form, onSubmit } = renderDealTypeForm('edit')
    const draft = { ...form.initialValues }
    const element = form.fields.find((field) => field.id === 'dealType')?.component?.({
      id: 'dealType',
      value: draft.dealType,
      setValue: (next) => { draft.dealType = next },
      setFormValue: (id, next) => { draft[id] = next },
    })
    if (!element) throw new Error('[internal] Missing deal type control')
    const field = element.props as React.ComponentProps<typeof DealTypeField>
    expect(field.value).toBeUndefined()
    field.onChange(token)
    expect(draft.dealTypeTouched).toBe(true)
    await act(() => form.onSubmit(draft))
    const { base, custom } = onSubmit.mock.calls[0][0]
    expect(base.dealType).toBe(token)
    expect(base).not.toHaveProperty('dealTypeTouched')
    expect(custom).toEqual({})
  })

  it.each([
    ['edit', { dealType: 'Renewal' }],
    ['create', {}],
  ] as const)('leaves the %s form clean after the type is changed and restored', (mode, initialValues) => {
    const { form } = renderDealTypeForm(mode, initialValues)
    const draft = { ...form.initialValues }
    const element = form.fields.find((field) => field.id === 'dealType')?.component?.({
      id: 'dealType',
      value: draft.dealType,
      setValue: (next) => { draft.dealType = next },
      setFormValue: (id, next) => { draft[id] = next },
    })
    if (!element) throw new Error('[internal] Missing deal type control')
    const field = element.props as React.ComponentProps<typeof DealTypeField>
    field.onChange('Upsell')
    field.onChange('Renewal')
    expect(draft).not.toHaveProperty('dealTypeTouched')
    if (mode === 'edit') expect(draft).toEqual(form.initialValues)
  })

  it.each([null, 'ReTiReD'])('preserves the hydrated deal type %s on a title-only edit', async (dealType) => {
    const { form, onSubmit } = renderDealTypeForm('edit', { dealType })
    await act(() => form.onSubmit({ ...form.initialValues, title: 'Retitled deal' }))
    expect(onSubmit.mock.calls[0][0].base.dealType).toBe(dealType)
  })

  it.each([undefined, 'Upsell'])('creates with draft deal type %s', async (dealType) => {
    const { form, onSubmit } = renderDealTypeForm('create')
    await act(() => form.onSubmit({ ...form.initialValues, dealType }))
    expect(onSubmit.mock.calls[0][0].base.dealType).toBe(dealType ?? null)
  })
})
