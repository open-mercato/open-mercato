/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FieldRegistry } from '@open-mercato/ui/backend/fields/registry'
import '@open-mercato/ui/backend/fields/phone'
import type { CustomFieldDefDto } from '@open-mercato/ui/backend/utils/customFieldDefs'
import { buildFormFieldFromCustomFieldDef } from '@open-mercato/ui/backend/utils/customFieldForms'
import type { CrudField } from '@open-mercato/ui/backend/CrudForm'
import { DealCustomFieldControl } from '../dealCustomFieldControl'
import enDict from '../../../../i18n/en.json'
import plDict from '../../../../i18n/pl.json'

function makeField(partial: Partial<CrudField> & { id: string; type: string }): CrudField {
  return { label: partial.id, ...partial } as unknown as CrudField
}

describe('DealCustomFieldControl with real PhoneFieldInput and DatePicker', () => {
  it('binds aria-required to the telephone input owning field.id rather than the preceding country combobox', () => {
    expect(FieldRegistry.getInput('phone')).toBeDefined()
    expect(FieldRegistry.inputRendersOwnError('phone')).toBe(true)

    const phoneDef: CustomFieldDefDto = {
      key: 'contact_phone',
      kind: 'phone',
      label: 'Contact phone',
      description: 'Direct line',
      validation: [{ rule: 'required', message: 'Phone is required' }],
    }
    const phoneField = buildFormFieldFromCustomFieldDef(phoneDef)
    expect(phoneField).not.toBeNull()

    const { container } = render(
      <I18nProvider locale="en" dict={enDict}>
        <DealCustomFieldControl
          field={phoneField!}
          value=""
          onChange={() => {}}
          error="Phone is required"
        />
      </I18nProvider>,
    )

    const countryCombobox = screen.getByRole('combobox', { name: 'Country code' })
    const phoneInput = screen.getByLabelText(/Contact phone/)
    const descriptionEl = screen.getByText('Direct line')
    const errorEl = screen.getByRole('alert')

    expect(phoneInput.tagName).toBe('INPUT')
    expect(phoneInput).toHaveAttribute('type', 'tel')
    expect(phoneInput).toHaveAttribute('id', 'cf_contact_phone')
    expect(phoneInput).toHaveAttribute('aria-required', 'true')
    expect(phoneInput).toHaveAttribute('aria-invalid', 'true')
    expect(phoneInput.getAttribute('aria-describedby')?.split(/\s+/)).toEqual([
      errorEl.id,
      descriptionEl.id,
    ])
    expect(errorEl).toHaveTextContent('Phone is required')

    expect(countryCombobox).not.toHaveAttribute('aria-required')
    expect(countryCombobox).not.toHaveAttribute('aria-invalid')
    expect(countryCombobox).not.toHaveAttribute('aria-describedby')
    expect(container.querySelectorAll('.text-status-error-text')).toHaveLength(1)
  })

  it.each([
    { locale: 'en' as const, dict: enDict, expectedRequired: 'Required', type: 'date' as const },
    { locale: 'pl' as const, dict: plDict, expectedRequired: 'Wymagane', type: 'datetime' as const },
  ])('exposes localized required description ($locale) on real DatePicker ($type) without invalid aria-required on button', ({ locale, dict, expectedRequired, type }) => {
    const field = makeField({
      id: `cf_${type}_real`,
      type,
      label: 'Close date',
      description: 'Target milestone',
      required: true,
    })

    const { rerender } = render(
      <I18nProvider locale={locale} dict={dict}>
        <DealCustomFieldControl
          field={field}
          value=""
          onChange={() => {}}
          error="Date is required"
        />
      </I18nProvider>,
    )

    const trigger = screen.getByLabelText(/Close date/)
    const requiredEl = screen.getByText(expectedRequired)
    const descriptionEl = screen.getByText('Target milestone')
    const errorEl = screen.getByText('Date is required')

    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger).toHaveAttribute('data-slot', 'date-picker-trigger')
    expect(trigger).not.toHaveAttribute('aria-required')
    expect(trigger).toHaveAttribute('aria-invalid', 'true')
    expect(requiredEl).toHaveClass('sr-only')
    expect(trigger.getAttribute('aria-describedby')?.split(/\s+/)).toEqual([
      requiredEl.id,
      descriptionEl.id,
      errorEl.id,
    ])
    expect(trigger).toHaveAccessibleDescription(`${expectedRequired} Target milestone Date is required`)

    rerender(
      <I18nProvider locale={locale} dict={dict}>
        <DealCustomFieldControl
          field={field}
          value="2026-05-24"
          onChange={() => {}}
        />
      </I18nProvider>,
    )

    expect(trigger).not.toHaveAttribute('aria-required')
    expect(trigger).not.toHaveAttribute('aria-invalid')
    expect(trigger).toHaveAccessibleDescription(`${expectedRequired} Target milestone`)
  })

  it('omits required description and aria-required on optional real DatePicker fields', () => {
    render(
      <I18nProvider locale="en" dict={enDict}>
        <DealCustomFieldControl
          field={makeField({ id: 'cf_optional_date', type: 'datepicker', label: 'Optional date' })}
          value=""
          onChange={() => {}}
        />
      </I18nProvider>,
    )

    const trigger = screen.getByLabelText('Optional date')
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger).not.toHaveAttribute('aria-required')
    expect(trigger).not.toHaveAttribute('aria-describedby')
    expect(screen.queryByText('Required')).toBeNull()
  })
})
