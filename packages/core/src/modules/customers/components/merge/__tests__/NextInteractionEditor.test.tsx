/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { setClientDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-store'
import type { ResolvedDateLocaleSettings } from '@open-mercato/shared/lib/date-locale'
import { NextInteractionEditor } from '../EntityMergeForm'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key, useOptionalLocale: () => 'en' }))
jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({ useOrganizationScopeVersion: () => 0 }))
jest.mock('../../formConfig', () => ({ createPersonEditFields: () => [], createCompanyEditFields: () => [] }))
jest.mock('../../detail/DealOwnerSelect', () => ({ DealOwnerSelect: () => null }))
jest.mock('../../detail/create/dealCustomFieldControl', () => ({ DealCustomFieldControl: () => null }))
jest.mock('../../detail/hooks/useCustomerDictionary', () => ({ useCustomerDictionary: () => ({ data: { map: {} } }) }))

const settings = (timeZone: string): ResolvedDateLocaleSettings => ({
  locale: null, dateFormat: null, dateTimeFormat: null, timeFormat: null, timeZone, firstDayOfWeek: null,
  sources: {} as ResolvedDateLocaleSettings['sources'],
})

afterEach(() => setClientDateLocaleSettings(null))

test('edits the next interaction time as wall time in the personal time zone', () => {
  setClientDateLocaleSettings(settings('Asia/Tokyo'))
  const onChange = jest.fn()
  render(<NextInteractionEditor value={{ name: 'Call', at: '2026-03-01T10:00:00.000Z' }} onChange={onChange} />)
  const input = screen.getByLabelText('customers.merge.interactionDate') as HTMLInputElement
  expect(input.value).toBe('2026-03-01T19:00')
  fireEvent.change(input, { target: { value: '2026-03-02T09:30' } })
  expect(onChange).toHaveBeenCalledWith({ name: 'Call', at: '2026-03-02T00:30:00.000Z' })
})
