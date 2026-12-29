/** @jest-environment jsdom */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { CrudCustomFieldRenderProps } from '@open-mercato/ui/backend/CrudForm'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import EnforcementPolicyForm, { type EnforcementPolicyFormValue } from '../EnforcementPolicyForm'

jest.mock('@open-mercato/ui/primitives/checkbox', () => ({
  Checkbox: ({ checked }: { checked: boolean }) => <input type="checkbox" checked={checked} readOnly />,
}))
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/components/TenantSelect', () => ({ TenantSelect: () => null }))
jest.mock('@open-mercato/core/modules/directory/components/OrganizationSelect', () => ({ OrganizationSelect: () => null }))

jest.mock('@open-mercato/ui/backend/CrudForm', () => ({
  CrudForm: ({ fields, initialValues, onSubmit }: {
    fields: Array<{ id: string; component: React.ComponentType<Partial<CrudCustomFieldRenderProps>> }>
    initialValues: EnforcementPolicyFormValue
    onSubmit: (values: EnforcementPolicyFormValue) => void
  }) => {
    const [values, setValues] = React.useState(initialValues)
    const AllowedMethods = fields.find((field) => field.id === 'allowedMethods')?.component
    return (
      <form onSubmit={(event) => { event.preventDefault(); onSubmit(values) }}>
        {AllowedMethods && (
          <AllowedMethods
            value={values.allowedMethods}
            values={values}
            setValue={(allowedMethods: unknown) => setValues((current) => ({ ...current, allowedMethods: allowedMethods as string[] }))}
          />
        )}
        <input
          aria-label="Deadline"
          type="datetime-local"
          value={values.enforcementDeadline}
          onChange={(event) => setValues({ ...values, enforcementDeadline: event.target.value })}
        />
        <button type="submit">Save</button>
      </form>
    )
  },
}))

test.each([403, 500])('editing a deadline preserves the saved restriction after method options return %s', async (status) => {
  jest.mocked(apiCall).mockResolvedValueOnce({ ok: false, status, result: null } as Awaited<ReturnType<typeof apiCall>>)
  const onSubmit = jest.fn()
  render(
    <I18nProvider locale="en" dict={{}}>
      <EnforcementPolicyForm
        value={{ id: 'existing-policy', audience: 'portal', allowedMethods: ['totp'] }}
        onCancel={jest.fn()}
        onSubmit={onSubmit}
      />
    </I18nProvider>,
  )
  await waitFor(() => expect(apiCall).toHaveBeenCalledWith('/api/security/enforcement/methods?audience=portal'))
  fireEvent.change(screen.getByLabelText('Deadline'), { target: { value: '2027-01-01T10:00' } })
  expect(screen.getByRole('checkbox')).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
    allowedMethods: ['totp'],
    enforcementDeadline: '2027-01-01T10:00',
  }))
})

test('defaults audience to portal and loads portal methods when restricted to portal-only audience', async () => {
  jest.mocked(apiCall).mockResolvedValueOnce({
    ok: true,
    status: 200,
    result: { audience: 'portal', methods: [{ type: 'totp', label: 'Authenticator app' }] },
  } as Awaited<ReturnType<typeof apiCall>>)
  const onSubmit = jest.fn()
  render(
    <I18nProvider locale="en" dict={{}}>
      <EnforcementPolicyForm
        allowedAudiences={['portal']}
        submitting={false}
        backHref="/backend/security/enforcement"
        onCancel={jest.fn()}
        onSubmit={onSubmit}
      />
    </I18nProvider>,
  )

  await waitFor(() => expect(apiCall).toHaveBeenCalledWith('/api/security/enforcement/methods?audience=portal'))
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ audience: 'portal' }))
})
