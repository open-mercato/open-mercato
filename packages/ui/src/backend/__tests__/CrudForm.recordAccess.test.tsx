/** @jest-environment jsdom */
jest.setTimeout(15000)

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: async () => ({ ok: true }) }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  __esModule: true,
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { z } from 'zod'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { ComponentOverride } from '@open-mercato/shared/modules/widgets/component-registry'
import { CrudForm, type CrudField, type CrudFormGroup } from '../CrudForm'
import { ComponentOverrideProvider } from '../injection/ComponentOverrideProvider'
import { FIELD_ACCESS_LOCK_HANDLE, type FieldAccessLockIconProps } from '../access/FieldAccessLockIcon'

const dict = {
  'ui.forms.actions.save': 'Save',
  'ui.forms.select.emptyOption': '—',
  'ui.recordAccess.field.readOnly': 'You can view this field but not edit it',
  'ui.recordAccess.field.masked': 'This value is masked and cannot be edited',
  'ui.recordAccess.form.readOnlyNotice': 'You can view this record but you are not allowed to edit it.',
}

const fields: CrudField[] = [
  { id: 'name', label: 'Name', type: 'text' },
  { id: 'email', label: 'Email', type: 'text' },
  { id: 'phone', label: 'Phone', type: 'text' },
  { id: 'salary', label: 'Salary', type: 'text' },
]

async function submit(container: HTMLElement) {
  const form = container.querySelector('form') as HTMLFormElement
  await act(async () => {
    fireEvent.submit(form)
  })
}

describe('CrudForm record access rendering', () => {
  it('renders read_only fields disabled with a lock indicator', () => {
    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Ada', email: 'ada@example.com', _access: { fields: { email: 'read_only' } } }}
        onSubmit={() => {}}
      />,
      { dict },
    )
    const email = container.querySelector('[data-crud-field-id="email"] input') as HTMLInputElement
    expect(email).toBeDisabled()
    const lock = container.querySelector('[data-crud-field-id="email"] [data-record-access-lock="read_only"]')
    expect(lock).not.toBeNull()
    expect(lock).toHaveAttribute('aria-label', 'You can view this field but not edit it')
    const name = container.querySelector('[data-crud-field-id="name"] input') as HTMLInputElement
    expect(name).not.toBeDisabled()
    expect(container.querySelector('[data-crud-field-id="name"] [data-record-access-lock]')).toBeNull()
  })

  it('renders masked fields read-only with the server value and never submits them or _access', async () => {
    const onSubmit = jest.fn()
    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        schema={z.object({
          name: z.string(),
          email: z.string().email(),
          phone: z.string().optional(),
          salary: z.string().optional(),
        })}
        initialValues={{
          name: 'Ada',
          email: '***',
          phone: '555',
          _access: { canEdit: true, fields: { email: 'masked', salary: 'hidden' } },
        }}
        onSubmit={onSubmit}
      />,
      { dict },
    )
    const email = container.querySelector('[data-crud-field-id="email"] input') as HTMLInputElement
    expect(email).toHaveValue('***')
    expect(email).toBeDisabled()
    expect(container.querySelector('[data-crud-field-id="email"] [data-record-access-lock="masked"]')).not.toBeNull()

    await submit(container)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const submitted = onSubmit.mock.calls[0][0] as Record<string, unknown>
    expect(submitted).toEqual({ name: 'Ada', phone: '555' })
    expect(submitted).not.toHaveProperty('_access')
    expect(submitted).not.toHaveProperty('email')
  })

  it('still parses the other fields when only a masked field fails the schema', async () => {
    const onSubmit = jest.fn()
    const { container } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={[
          { id: 'name', label: 'Name', type: 'text' },
          { id: 'stageId', label: 'Stage', type: 'text' },
          { id: 'amount', label: 'Amount', type: 'decimal' },
        ]}
        schema={z.object({
          name: z.string().transform((value) => value.trim()),
          stageId: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),
          amount: z.preprocess((value) => Number(value), z.number()),
        })}
        initialValues={{
          name: '  Ada  ',
          stageId: '',
          amount: '••••',
          _access: { canEdit: true, fields: { amount: 'masked' } },
        }}
        onSubmit={onSubmit}
      />,
      { dict },
    )
    const amount = container.querySelector('[data-crud-field-id="amount"] input') as HTMLInputElement
    expect(amount).toHaveValue('••••')
    expect(amount).toBeDisabled()

    await submit(container)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toEqual({ name: 'Ada' })
  })

  it('removes hidden fields and drops a group left empty', () => {
    const groups: CrudFormGroup[] = [
      { id: 'identity', title: 'Identity', fields: ['name', 'email'] },
      { id: 'compensation', title: 'Compensation', fields: ['salary'] },
    ]
    const { container, queryByText } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        groups={groups}
        initialValues={{ name: 'Ada', _access: { fields: { salary: 'hidden', email: 'hidden' } } }}
        onSubmit={() => {}}
      />,
      { dict },
    )
    expect(container.querySelector('[data-crud-field-id="salary"]')).toBeNull()
    expect(container.querySelector('[data-crud-field-id="email"]')).toBeNull()
    expect(container.querySelector('[data-crud-field-id="name"]')).not.toBeNull()
    expect(queryByText('Compensation')).toBeNull()
    expect(queryByText('Identity')).not.toBeNull()
  })

  it('disables submit and shows a notice when canEdit is false', async () => {
    const onSubmit = jest.fn()
    const { container, getByText, queryAllByRole } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Ada', _access: { canEdit: false } }}
        onSubmit={onSubmit}
      />,
      { dict },
    )
    expect(getByText('You can view this record but you are not allowed to edit it.')).toBeInTheDocument()
    expect(container.querySelector('[data-record-access-notice]')).not.toBeNull()
    expect(queryAllByRole('button', { name: 'Save' })).toHaveLength(0)
    const name = container.querySelector('[data-crud-field-id="name"] input') as HTMLInputElement
    expect(name).toBeDisabled()

    await submit(container)
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('keeps behavior unchanged without _access', async () => {
    const onSubmit = jest.fn()
    const { container, queryAllByRole } = renderWithProviders(
      <CrudForm
        title="Form"
        fields={fields}
        initialValues={{ name: 'Ada', email: 'ada@example.com' }}
        onSubmit={onSubmit}
      />,
      { dict },
    )
    expect(container.querySelector('[data-record-access-lock]')).toBeNull()
    expect(container.querySelector('[data-record-access-notice]')).toBeNull()
    expect(queryAllByRole('button', { name: 'Save' }).length).toBeGreaterThan(0)
    for (const id of ['name', 'email', 'phone', 'salary']) {
      const input = container.querySelector(`[data-crud-field-id="${id}"] input`) as HTMLInputElement
      expect(input).not.toBeDisabled()
    }

    await submit(container)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0][0]).toEqual({ name: 'Ada', email: 'ada@example.com' })
  })

  it('passes entity, record, field and level to a registered field-lock wrapper', () => {
    const received: FieldAccessLockIconProps[] = []
    const overrides: ComponentOverride[] = [{
      target: { componentId: FIELD_ACCESS_LOCK_HANDLE },
      priority: 0,
      wrapper: (Original: React.ComponentType<unknown>) => {
        function RevealLock(props: FieldAccessLockIconProps) {
          received.push(props)
          return (
            <span data-testid={`lock-${props.field}`}>
              <Original {...props} />
            </span>
          )
        }
        return RevealLock as React.ComponentType<unknown>
      },
    }]
    const { container, getByTestId } = renderWithProviders(
      <ComponentOverrideProvider overrides={overrides}>
        <CrudForm
          title="Form"
          entityId="customers:customer_person_profile"
          fields={fields}
          initialValues={{
            id: 'rec-1',
            name: 'Ada',
            email: 'ada@example.com',
            salary: '***',
            _access: { fields: { email: 'read_only', salary: 'masked' } },
          }}
          onSubmit={() => {}}
        />
      </ComponentOverrideProvider>,
      { dict },
    )
    expect(getByTestId('lock-email').querySelector('[data-record-access-lock="read_only"]')).not.toBeNull()
    expect(getByTestId('lock-salary').querySelector('[data-record-access-lock="masked"]')).not.toBeNull()
    expect(container.querySelector('[data-crud-field-id="name"] [data-record-access-lock]')).toBeNull()
    expect(received).toEqual(expect.arrayContaining([
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', field: 'email', level: 'read_only' },
      { entityId: 'customers:customer_person_profile', recordId: 'rec-1', field: 'salary', level: 'masked' },
    ]))
  })
})
