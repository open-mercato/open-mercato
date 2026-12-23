/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, waitFor } from '@testing-library/react'
import type { CrudCustomField, CrudCustomFieldRenderProps, CrudField } from '@open-mercato/ui/backend/CrudForm'
import type { DictionaryOption } from '@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect'
import plPlannerDict from '../../../planner/i18n/pl.json'

const mockApiCall = jest.fn()
const mockLoadUnavailabilityReasonEntries = jest.fn()
const mockCreateUnavailabilityReasonEntry = jest.fn()

let capturedFetchOptions: (() => Promise<DictionaryOption[]>) | null = null
let capturedReasonOnChange: ((next: string | undefined) => void) | null = null
let capturedFormValues: Record<string, unknown> = {}

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => mockApiCall(...args),
}))

jest.mock('@open-mercato/shared/lib/frontend/useOrganizationScope', () => ({
  useOrganizationScopeVersion: () => 1,
}))

jest.mock('@open-mercato/ui/primitives/date-locale-settings', () => ({
  resolveDisplayTimeZone: () => 'UTC',
}))

jest.mock('@open-mercato/ui/backend/inputs', () => ({
  LookupSelect: () => null,
}))

jest.mock('@open-mercato/core/modules/planner/components/unavailabilityReasons', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/planner/lib/unavailabilityReasons')
  return {
    loadUnavailabilityReasonEntries: (...args: unknown[]) => mockLoadUnavailabilityReasonEntries(...args),
    createUnavailabilityReasonEntry: (...args: unknown[]) => mockCreateUnavailabilityReasonEntry(...args),
    localizeUnavailabilityReasonLabel: actual.localizeUnavailabilityReasonLabel,
  }
})

jest.mock('@open-mercato/core/modules/dictionaries/components/DictionaryEntrySelect', () => ({
  DictionaryEntrySelect: ({
    fetchOptions,
    onChange,
  }: {
    fetchOptions: () => Promise<DictionaryOption[]>
    onChange: (next: string | undefined) => void
  }) => {
    capturedFetchOptions = fetchOptions
    capturedReasonOnChange = onChange
    return <div data-testid="reason-select" />
  },
}))

jest.mock('@open-mercato/ui/backend/CrudForm', () => {
  const ReactLib = require('react') as typeof import('react')
  const isCustomField = (field: CrudField): field is CrudCustomField =>
    field.type === 'custom' && typeof field.component === 'function'

  const CrudFormHarness = ({
    fields = [],
    initialValues = {},
  }: {
    fields?: CrudField[]
    initialValues?: Record<string, unknown>
  }) => {
    const [values, setValues] = ReactLib.useState<Record<string, unknown>>(initialValues)
    capturedFormValues = values
    const setFormValue = ReactLib.useCallback((id: string, next: unknown) => {
      setValues((current) => {
        const updated = { ...current, [id]: next }
        capturedFormValues = updated
        return updated
      })
    }, [])

    return (
      <form>
        {fields.filter(isCustomField).map((field) => {
          const props: CrudCustomFieldRenderProps = {
            id: field.id,
            value: values[field.id],
            values,
            setValue: (next: unknown) => setFormValue(field.id, next),
            setFormValue,
          }
          return (
            <div key={field.id} data-testid={`field-${field.id}`}>
              {field.component(props)}
            </div>
          )
        })}
      </form>
    )
  }

  return { __esModule: true, CrudForm: CrudFormHarness }
})

const polishDict = plPlannerDict as Record<string, string>

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (key: string, fallback?: string) => polishDict[key] ?? fallback ?? key,
}))

import { LeaveRequestForm } from '../LeaveRequestForm'

describe('LeaveRequestForm seeded unavailability reason localization (issue #11808)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    capturedFetchOptions = null
    capturedReasonOnChange = null
    capturedFormValues = {}
    mockApiCall.mockImplementation(async (url: string) => {
      if (url === '/api/auth/feature-check') {
        return { ok: true, result: { granted: ['dictionaries.view', 'dictionaries.manage'] } }
      }
      return { ok: true, result: { items: [] } }
    })
    mockLoadUnavailabilityReasonEntries.mockResolvedValue([
      { id: 'r-sick', value: 'Sick off', label: 'Sick off', color: null, icon: null },
      { id: 'r-hol', value: 'Holidays', label: 'Holidays', color: null, icon: null },
      { id: 'r-wfh', value: 'Work from home', label: 'Work from home', color: null, icon: null },
      { id: 'r-unsp', value: 'Unspecified', label: 'Unspecified', color: null, icon: null },
      { id: 'r-custom', value: 'Szkolenie zewnętrzne', label: 'Szkolenie zewnętrzne', color: null, icon: null },
    ])
  })

  it('localizes default seeded reasons (including legacy "Sick off") while preserving custom labels and raw stored values', async () => {
    render(
      <LeaveRequestForm
        title="Utwórz wniosek urlopowy"
        backHref="/backend/staff/leave-requests"
        cancelHref="/backend/staff/leave-requests"
        initialValues={{}}
        onSubmit={async () => {}}
      />,
    )

    await waitFor(() => expect(capturedFetchOptions).not.toBeNull())

    let options: DictionaryOption[] = []
    await act(async () => {
      options = await capturedFetchOptions!()
    })

    expect(options.map((option) => option.label)).toEqual([
      'Zwolnienie lekarskie',
      'Urlop',
      'Praca zdalna',
      'Nieokreślony',
      'Szkolenie zewnętrzne',
    ])

    await act(async () => {
      capturedReasonOnChange?.('r-sick')
    })

    expect(capturedFormValues.unavailabilityReasonEntryId).toBe('r-sick')
    expect(capturedFormValues.unavailabilityReasonValue).toBe('Sick off')
  })
})
